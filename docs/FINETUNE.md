# Fine-Tuning My Marimo (`MiniCPM5-2B`)

My Marimo can passively collect clean local conversation examples while you chat, ready for personal **LoRA SFT** or **DPO** fine-tuning on OpenBMB `openbmb/MiniCPM5-2B` and converting into a **GGUF LoRA adapter** (`--lora`) that runs on top of any `MiniCPM5-2B` GGUF base.

## 1. Collect & Export Local Training Data

1. Open **Settings → Development** and enable **Enable fine-tune dataset capture**.
2. While chatting, hover over assistant replies to use:
   - **Feels right**: saves the conversation turn into `data/training/sft.jsonl` (`{"messages": [...]}`).
   - **Improve reply**: lets you write the ideal response and saves a `chosen` / `rejected` preference pair into `data/training/dpo.jsonl`.
3. Click **Export SFT** (`my-marimo-sft.jsonl`) or **Export DPO** (`my-marimo-dpo.jsonl`) in **Settings → Development**. Sensitive bearer/API token patterns are scrubbed automatically before saving.

### Semi-Automated Batch Workbench (Human-in-the-Loop)

To build a balanced SFT/DPO dataset faster while reviewing every reply before it enters `sft.jsonl` or `dpo.jsonl`:

```bash
# 1. Generate candidate replies from your local MiniCPM5 endpoint into data/training/queue.json
#    (seeds data/training/prompts.json from docs/training-prompts.example.json on first run)
npm run training -- generate --model MiniCPM5-2B

# Optional: also pull clean text-only turns from data/chats/*.json
npm run training -- import-chats --limit 20

# 2. Review queued replies interactively (keep as SFT, rewrite for DPO, or skip)
npm run training -- review

# 3. Audit sft.jsonl and dpo.jsonl for schema errors, duplicate prompts, and leaked style habits
npm run training -- validate
```

You can also pass `--teacher-model MiniCPM5-15B-A2.5B` to `generate` to stage a teacher draft alongside the target `MiniCPM5-2B` reply for faster DPO review.

## 2. Train a LoRA Adapter (`openbmb/MiniCPM5-2B`)

Following OpenBMB's [`MiniCPM/skills`](https://github.com/OpenBMB/MiniCPM/tree/main/skills) recipes:

- **Single consumer GPU (tight VRAM, QLoRA):** use Unsloth (`LOAD_IN_4BIT=True`) against `openbmb/MiniCPM5-2B` with `messages` formatted via `tok.apply_chat_template(r["messages"], tokenize=False)`.
- **Bare-metal TRL + PEFT (included script):** run `scripts/train_lora.py` with a Python 3.11 venv (`uv venv --python 3.11 data/training/.venv`) to run SFT (`SFTConfig(assistant_only_loss=True)` with OpenBMB's ChatML `{% generation %}` training template patch) followed by DPO on `openbmb/MiniCPM5-2B`, then export directly to `data/adapters/my-marimo-lora.gguf`.
- **Target modules:** `["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"]`.

## 3. Convert the PEFT Adapter → GGUF LoRA

Using `convert_lora_to_gguf.py` from `llama.cpp`:

```bash
python convert_lora_to_gguf.py ./runs/minicpm5_lora/adapter_final \
  --base /path/to/local/hf/snapshot/openbmb/MiniCPM5-2B \
  --outtype f16 \
  --outfile my-marimo-lora.gguf
```

Pass the local Hugging Face cache/snapshot directory to `--base` (`scripts/train_lora.py` resolves this automatically via `snapshot_download(..., local_files_only=True)`).

## 4. Run Your Adapter With My Marimo

1. Place `my-marimo-lora.gguf` inside `data/adapters/`.
2. Select it under **Settings → Development → GGUF LoRA Adapter** to generate the exact `llama-server` command:

```bash
llama-server -hf openbmb/MiniCPM5-2B-GGUF:Q8_0 \
  --lora data/adapters/my-marimo-lora.gguf \
  -c 8192 --jinja --min-p 0 --host 127.0.0.1 --port 8080
```

A single `f16` GGUF LoRA adapter works across `Q4_K_M`, `Q8_0`, and `F16` base quants, while `SOUL.md` and `VOICE.md` continue steering live context.
