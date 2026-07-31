# nenrin dream — cron setup

外部 scheduler (Windows Task Scheduler / cron) から `hooks/nenrin-dream.ts`
を叩くための標準セット。「動いていない」を「気づかないまま静かに失敗する」
のを止めるため、**失敗時は 60 秒以内に Discord 等の外部 channel へ push**
することを要件にしている。

- Issue: <https://github.com/edhiblemeer/nenrin/issues/10>
- Root cause: meer lane 22:00 dream ingest が 76 分 誰にも届かず消えた
  (2026-07-31 実損 incident)
- 議事録: `D:\dev\secretary\claudedocs\nenrin_v4_design_meeting_2026-07-31.md`
  §2-E 「壊れ方が静か」pain 対応

## What it does

1. `bun hooks/nenrin-dream.ts` を lane cwd で起動 (stdin JSON: `{"cwd": "..."}`)
2. stdout / stderr / exit code を capture
3. 実行 log を `<cwd>/.nenrin/cron.log` に append (ISO ts + tag prefix)
4. `exit != 0` **または** `stderr が空でない` → 失敗扱いで alert
5. alert = `NENRIN_ALERT_SCRIPT` (default `<cwd>/scripts/discord_secretary_post.py`)
   を `python <script> "<message>"` で invoke
6. alert 送信の timeout = 60s (issue #10 SLA)

## Files

| Path                              | Purpose                        |
| --------------------------------- | ------------------------------ |
| `scripts/cron/dream-nightly.ps1`  | Windows Task Scheduler 用      |
| `scripts/cron/dream-nightly.sh`   | Linux / macOS cron 用          |
| `docs/CRON_SETUP.md`              | 本 doc                         |

両 script とも exit code は共通:

| Exit | 意味                                              |
| ---- | ------------------------------------------------- |
| 0    | success (log append のみ、通知なし)               |
| 1    | dream 実行が失敗 → alert 送信済み                 |
| 2    | dream timeout → alert 送信済み                    |
| 3    | dream 自体は通ったが alert 送信に失敗             |
| 4    | 引数 / 環境エラー (`cwd` 不在、`bun` 不在 等)     |

## Windows Task Scheduler 登録

各 lane で **別 task** として登録する (task 名に lane 名を含めるのが分かりやすい)。

### 例: meer lane を 22:00 に実行

```bat
schtasks /Create ^
  /TN "nenrin\dream-nightly-meer" ^
  /TR "pwsh -NoProfile -File D:\dev\nenrin\scripts\cron\dream-nightly.ps1 -Cwd D:\dev\meer-manager" ^
  /SC DAILY ^
  /ST 22:00 ^
  /RL LIMITED ^
  /F
```

### 各 lane 分まとめて登録

```bat
for %L in (boost meer-manager pet_ai_aiary tasteck secretary) do (
  schtasks /Create ^
    /TN "nenrin\dream-nightly-%L" ^
    /TR "pwsh -NoProfile -File D:\dev\nenrin\scripts\cron\dream-nightly.ps1 -Cwd D:\dev\%L" ^
    /SC DAILY /ST 22:00 /RL LIMITED /F
)
```

### alert 先を lane 別に切り替える

Task の設定で環境変数 `NENRIN_ALERT_SCRIPT` を指定する
(schtasks では task を作った後、Task Scheduler GUI か
`Register-ScheduledTask` PowerShell で env を注入する)。既定は
`<Cwd>\scripts\discord_secretary_post.py` を look up する。

```powershell
# 例: meer は boss channel post script、boost は boost 用 post script に振る
pwsh -File D:\dev\nenrin\scripts\cron\dream-nightly.ps1 `
  -Cwd D:\dev\meer-manager `
  -AlertScript D:\dev\_hub\scripts\discord_post.py
```

### 登録内容の確認 / 削除

```bat
schtasks /Query /TN "nenrin\dream-nightly-meer" /V /FO LIST
schtasks /Delete /TN "nenrin\dream-nightly-meer" /F
```

## Linux / macOS crontab

```
# m h dom mon dow  command
0 22 * * * /path/to/nenrin/scripts/cron/dream-nightly.sh --cwd /home/me/lanes/meer-manager >> /home/me/lanes/meer-manager/.nenrin/cron.stdout 2>&1
```

環境変数を crontab で渡す例:

```
NENRIN_ALERT_SCRIPT=/home/me/lanes/_hub/scripts/discord_post.py
0 22 * * * /path/to/nenrin/scripts/cron/dream-nightly.sh --cwd /home/me/lanes/boost
```

## Dry-run verify

alert path が繋がっているかを、実 dream を走らせずに検査する。

```powershell
# Windows
pwsh -File D:\dev\nenrin\scripts\cron\dream-nightly.ps1 -Cwd D:\dev\meer-manager -DryRun
```

```bash
# Linux/macOS
./scripts/cron/dream-nightly.sh --cwd /home/me/lanes/meer-manager --dry-run
```

Discord 側に以下のような 1 行が届けば OK:

```
[nenrin dream DRY-RUN] 2026-07-31T22:00:00+09:00 cwd=D:\dev\meer-manager — alert path test only
```

届かないときは `<cwd>/.nenrin/cron.log` の末尾を確認する
(`ALERT_SCRIPT not found`, `ALERT_TIMEOUT`, `ALERT_FAIL exit=…` のいずれかが出る)。

## Log format sample

`<cwd>/.nenrin/cron.log` に append される行の例:

### 成功時

```
[2026-07-31T22:00:00+09:00] START cwd=D:\dev\meer-manager repo=D:\dev\nenrin dryRun=False timeout=300s
[2026-07-31T22:00:02+09:00] END exit=0 stdout_bytes=64 stderr_bytes=0
[2026-07-31T22:00:02+09:00] STDOUT 🌳 [nenrin dream] 1 日分の INBOX を events に取り込みました (LLM 分類は次段の実装で).
```

### 失敗時 (dream 側で例外)

```
[2026-07-31T22:00:00+09:00] START cwd=D:\dev\meer-manager repo=D:\dev\nenrin dryRun=False timeout=300s
[2026-07-31T22:00:03+09:00] END exit=1 stdout_bytes=0 stderr_bytes=182
[2026-07-31T22:00:03+09:00] STDERR SqliteError: database is locked
[2026-07-31T22:00:03+09:00] ALERT_OK sent via D:\dev\secretary\scripts\discord_secretary_post.py
```

### timeout 時

```
[2026-07-31T22:00:00+09:00] START cwd=D:\dev\meer-manager repo=D:\dev\nenrin dryRun=False timeout=300s
[2026-07-31T22:05:00+09:00] TIMEOUT after 300s stderr=
[2026-07-31T22:05:00+09:00] ALERT_OK sent via D:\dev\secretary\scripts\discord_secretary_post.py
```

## Discord push format sample

`NENRIN_ALERT_SCRIPT` (Python) に第 1 引数として渡す文字列は以下の形:

```
[nenrin dream FAIL] 2026-07-31T22:00:03+09:00 cwd=D:\dev\meer-manager exit=1
stderr: SqliteError: database is locked
```

```
[nenrin dream TIMEOUT] 2026-07-31T22:05:00+09:00 cwd=D:\dev\meer-manager — exceeded 300s. tail:
```

```
[nenrin dream DRY-RUN] 2026-07-31T22:00:00+09:00 cwd=D:\dev\meer-manager — alert path test only
```

## Operational notes

- **1 lane = 1 task**: cross-lane で 1 task にまとめない。1 lane が固まると
  全 lane の dream が巻き込まれ、issue #10 と同じ「静かな失敗」に戻る。
- **alert script は同一 host 前提**: `discord_secretary_post.py` は
  meer-bridge (`localhost:7900/send`) 経由。alert path 自体が bridge に
  依存するので、bridge が落ちていると alert も落ちる。二重化したい場合は
  `NENRIN_ALERT_SCRIPT` を「複数 channel に順に投げる wrapper」に差し替える。
- **cron.log の rotation**: 現状 append only。lane 側で `logrotate` 等が
  必要になったら別 task で `.nenrin/cron.log` を月次 rotate する。
- **verify skip**: 秘書 lane の 実 nenrin.db / 実 Task Scheduler entry は
  触らない。各 lane 個別 test で `--dry-run` を先に走らせて Discord 着信を
  目視確認してから本番 schedule を有効化すること。
