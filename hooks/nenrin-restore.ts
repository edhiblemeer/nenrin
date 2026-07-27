#!/usr/bin/env bun
/**
 * nenrin v2 — 現在地の復元 (PostCompact / SessionStart 共用)
 *
 * 圧縮の直後と、セッションの起動時に、INBOX の「現在地」を読み直して context へ戻す。
 *
 * 読み込みを PreCompact ではなく PostCompact に置いているのは、
 * 圧縮前に入れた内容はその圧縮でまとめて要約されてしまうため。
 * 空になった直後に補充するのが正しい順序になる。
 *
 * 使い方:
 *   bun nenrin-restore.ts --mode=compact   圧縮直後。今日の現在地を戻す
 *   bun nenrin-restore.ts --mode=start     起動時。直近の日の現在地を戻す
 *
 * Safety: 現在地がまだ書かれていない場合は「何も出力せず正常終了」。
 *   → v2 を入れただけで何も書いていないプロジェクトには一切影響しない。
 */

import { readHookInput, recordGiveUp } from "./lib/hookio.ts";
import { readLatestLocation, readLatestLocationAnyDay } from "./lib/inbox.ts";
import { inboxPath, today } from "./lib/paths.ts";

type Mode = "compact" | "start";

function parseMode(): Mode {
  const arg = process.argv.find((a) => a.startsWith("--mode="));
  return arg?.slice("--mode=".length) === "start" ? "start" : "compact";
}

async function main() {
  try {
    const { cwd } = await readHookInput();
    if (!cwd) return;

    const mode = parseMode();

    if (mode === "compact") {
      // 圧縮直後。今日の分だけを見る。今日まだ何も書いていなければ何もしない。
      const block = readLatestLocation(inboxPath(cwd, today()));
      if (!block) return;
      process.stdout.write(
        `🌳 [nenrin / 圧縮直後] 直前に自分で書いた現在地です。` +
          `圧縮で流れが切れているので、ここから再開してください:\n\n${block}\n`
      );
      return;
    }

    // 起動時。今日が無ければ、過去のいちばん新しい日から引く。
    const found = readLatestLocationAnyDay(cwd);
    if (!found) return;
    const when = found.date === today() ? "今日" : `${found.date}`;
    process.stdout.write(
      `🌳 [nenrin / 起動] ${when}の時点で自分が書いた現在地です。` +
        `続きから始めてください:\n\n${found.block}\n`
    );
  } catch {
    recordGiveUp("restore: 例外");
  }
}

main();
