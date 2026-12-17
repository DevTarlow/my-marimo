"""Train a MiniCPM5-2B LoRA adapter (SFT -> DPO) and convert it to GGUF for My Marimo."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

import torch
from datasets import Dataset
from huggingface_hub import snapshot_download
from peft import LoraConfig, get_peft_model
from transformers import AutoModelForCausalLM, AutoTokenizer, set_seed
from trl import DPOConfig, DPOTrainer, SFTConfig, SFTTrainer

# Matches MiniCPM5-2B's native non-thinking chat template byte-for-byte while adding
# `{% generation %}` so TRL's `assistant_only_loss=True` masks system/user/<think> tokens.
TRAIN_CHAT_TEMPLATE = (
    "{{- bos_token }}"
    "{%- for message in messages %}"
    "{%- if message['role'] == 'system' %}"
    "{{- '<|im_start|>system\\n' + message['content'] + '<|im_end|>\\n' }}"
    "{%- elif message['role'] == 'user' %}"
    "{{- '<|im_start|>user\\n' + message['content'] + '<|im_end|>\\n' }}"
    "{%- elif message['role'] == 'assistant' %}"
    "{{- '<|im_start|>assistant\\n<think>\\n\\n</think>\\n\\n' }}"
    "{%- generation %}"
    "{{- message['content'].lstrip('\\n') + '<|im_end|>' }}"
    "{%- endgeneration %}"
    "{{- '\\n' }}"
    "{%- endif %}"
    "{%- endfor %}"
    "{%- if add_generation_prompt %}"
    "{{- '<|im_start|>assistant\\n<think>\\n\\n</think>\\n\\n' }}"
    "{%- endif %}"
)

LORA_TARGET_MODULES = [
    "q_proj",
    "k_proj",
    "v_proj",
    "o_proj",
    "gate_proj",
    "up_proj",
    "down_proj",
]


def load_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    rows = []
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            stripped = line.strip()
            if stripped:
                rows.append(json.loads(stripped))
    return rows


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Train MiniCPM5-2B LoRA (SFT -> DPO) -> GGUF")
    parser.add_argument("--base-model", default="openbmb/MiniCPM5-2B")
    parser.add_argument("--sft", default="data/training/sft.jsonl")
    parser.add_argument("--dpo", default="data/training/dpo.jsonl")
    parser.add_argument("--output-dir", default="data/training/runs/marimo-v1")
    parser.add_argument("--gguf-out", default="data/adapters/my-marimo-lora.gguf")
    parser.add_argument(
        "--convert-script",
        default=str(Path.home() / "llama.cpp" / "convert_lora_to_gguf.py"),
    )
    parser.add_argument("--sft-epochs", type=float, default=3.0)
    parser.add_argument("--dpo-epochs", type=float, default=2.0)
    parser.add_argument("--sft-lr", type=float, default=1e-4)
    parser.add_argument("--dpo-lr", type=float, default=5e-5)
    parser.add_argument("--dpo-beta", type=float, default=0.1)
    parser.add_argument("--max-length", type=int, default=2048)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--skip-gguf", action="store_true")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    set_seed(args.seed)

    sft_rows = load_jsonl(Path(args.sft))
    dpo_rows = load_jsonl(Path(args.dpo))
    if not sft_rows and not dpo_rows:
        raise SystemExit("No training rows found in SFT or DPO files.")

    print(f"Loaded {len(sft_rows)} SFT rows and {len(dpo_rows)} DPO pairs.")
    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    orig_tok = AutoTokenizer.from_pretrained(args.base_model, use_fast=True)
    if orig_tok.pad_token is None:
        orig_tok.pad_token = orig_tok.eos_token

    if sft_rows:
        rendered_native = orig_tok.apply_chat_template(sft_rows[0]["messages"], tokenize=False)
        sft_tok = AutoTokenizer.from_pretrained(args.base_model, use_fast=True)
        if sft_tok.pad_token is None:
            sft_tok.pad_token = sft_tok.eos_token
        sft_tok.chat_template = TRAIN_CHAT_TEMPLATE
        rendered_train = sft_tok.apply_chat_template(sft_rows[0]["messages"], tokenize=False)
        assert rendered_native == rendered_train, (
            "TRAIN_CHAT_TEMPLATE diverged from native MiniCPM5 chat_template!"
        )
    else:
        sft_tok = orig_tok

    use_bf16 = torch.cuda.is_available() and torch.cuda.is_bf16_supported()
    dtype = torch.bfloat16 if use_bf16 else torch.float16
    model = AutoModelForCausalLM.from_pretrained(
        args.base_model,
        dtype=dtype,
        attn_implementation="sdpa",
    )
    model.config.use_cache = False
    model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})

    lora = LoraConfig(
        r=16,
        lora_alpha=32,
        lora_dropout=0.05,
        bias="none",
        task_type="CAUSAL_LM",
        target_modules=LORA_TARGET_MODULES,
    )
    model = get_peft_model(model, lora)
    model.print_trainable_parameters()

    if sft_rows and args.sft_epochs > 0:
        print(f"\n=== Stage 1: SFT ({len(sft_rows)} rows, {args.sft_epochs} epochs) ===")
        sft_ds = Dataset.from_list([{"messages": r["messages"]} for r in sft_rows])
        sft_trainer = SFTTrainer(
            model=model,
            args=SFTConfig(
                output_dir=str(output_dir / "sft"),
                num_train_epochs=args.sft_epochs,
                per_device_train_batch_size=2,
                gradient_accumulation_steps=4,
                learning_rate=args.sft_lr,
                warmup_steps=max(1, len(sft_rows) // 4),
                lr_scheduler_type="cosine",
                bf16=use_bf16,
                fp16=not use_bf16,
                optim="adamw_bnb_8bit",
                max_length=args.max_length,
                packing=False,
                assistant_only_loss=True,
                logging_steps=1,
                save_strategy="no",
                report_to=[],
                remove_unused_columns=False,
                seed=args.seed,
            ),
            train_dataset=sft_ds,
            processing_class=sft_tok,
        )
        sft_trainer.train()

    if dpo_rows and args.dpo_epochs > 0:
        print(f"\n=== Stage 2: DPO ({len(dpo_rows)} pairs, {args.dpo_epochs} epochs) ===")
        dpo_ds = Dataset.from_list(
            [
                {
                    "prompt": r["messages"],
                    "chosen": [{"role": "assistant", "content": r["chosen"]}],
                    "rejected": [{"role": "assistant", "content": r["rejected"]}],
                    "chat_template_kwargs": {"enable_thinking": False},
                }
                for r in dpo_rows
            ]
        )
        dpo_trainer = DPOTrainer(
            model=model,
            ref_model=None,
            args=DPOConfig(
                output_dir=str(output_dir / "dpo"),
                num_train_epochs=args.dpo_epochs,
                per_device_train_batch_size=1,
                gradient_accumulation_steps=8,
                learning_rate=args.dpo_lr,
                beta=args.dpo_beta,
                warmup_steps=max(1, len(dpo_rows) // 8),
                lr_scheduler_type="cosine",
                bf16=use_bf16,
                fp16=not use_bf16,
                optim="adamw_bnb_8bit",
                max_length=args.max_length,
                logging_steps=1,
                save_strategy="no",
                report_to=[],
                seed=args.seed,
            ),
            train_dataset=dpo_ds,
            processing_class=orig_tok,
        )
        dpo_trainer.train()

    adapter_dir = output_dir / "adapter_final"
    model.save_pretrained(str(adapter_dir))
    print(f"\nSaved PEFT adapter to {adapter_dir}")

    if not args.skip_gguf:
        convert_script = Path(args.convert_script)
        if not convert_script.exists():
            raise SystemExit(f"Converter not found: {convert_script}")
        gguf_out = Path(args.gguf_out)
        gguf_out.parent.mkdir(parents=True, exist_ok=True)
        base_path = Path(args.base_model)
        resolved_base = (
            str(base_path)
            if base_path.exists()
            else snapshot_download(args.base_model, local_files_only=True)
        )
        cmd = [
            sys.executable,
            str(convert_script),
            str(adapter_dir),
            "--base",
            resolved_base,
            "--outtype",
            "f16",
            "--outfile",
            str(gguf_out),
        ]
        print("Running:", " ".join(cmd))
        subprocess.run(cmd, check=True)
        print(f"GGUF LoRA adapter ready: {gguf_out}")


if __name__ == "__main__":
    main()
