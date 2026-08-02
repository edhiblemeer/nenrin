/**
 * nenrin v2 — hook の入出力とセッション状態
 *
 * v1 の nenrin-reinject.ts で確立した規律をそのまま踏襲する:
 *   - stdin が来ない環境でも固まらない（タイムアウトで空を返す）
 *   - 何が起きても黙って正常終了する（セッションを壊さない）
 *
 * ただし v2 では「黙って諦めた」ことを数える。安全弁が自分の失敗を隠すと、
 * 効いていないことに気づけないため。
 */

import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { STATE_PATH } from "./paths.ts";

export type HookInput = {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  trigger?: string;
  [k: string]: unknown;
};

export type SessionState = {
  /** v1: 最後に PERSONA ANCHOR を再注入した時点の推定トークン数 */
  lastInjectTokens?: number;
  /** 最後に「現在地を書け」と促した時点の推定トークン数 */
  lastCheckpointTokens?: number;
  /** このセッションで圧縮が起きた回数 */
  compactCount?: number;
  /** 直前の圧縮が起きた時点の推定トークン数 */
  lastCompactTokens?: number;
  /**
   * 観測された圧縮の間隔（推定トークン）。
   * 現在地を書かせる頻度をこれに合わせる。コンテキスト長も圧縮設定も
   * 環境によって違うので、固定値では必ずどこかで外れる。
   */
  observedCompactInterval?: number;
  /**
   * v3.1 β (2026-07-27 boss 助言): transcript file を incremental read する
   * ための「前回読み終わった byte 位置」と「そこまでに積んだ chars 生値」。
   * 次回 estimateTokens に渡すと差分だけ読んで前回累積に足す。
   */
  lastReadOffset?: number;
  lastAccumulatedChars?: number;
  /** v4 M1: 初回 UserPromptSubmit で auto-load 済み flag */
  firstPromptDone?: boolean;
  /** v4 M3: session 内 累計 turn 数 */
  turnCount?: number;
  /** v4 M3: 最後に turn reminder を出した turn 番号 */
  lastTurnReminderTurn?: number;
  /**
   * ★2026-08-02 追加★ 最後に「紙が伸びたので記憶にしてください」と促した時点の
   * 紙の大きさ (bytes)。
   *
   * ★なぜ紙の量で見るか★ (代表 2026-08-02 19:45):
   *   「ドリーミング作業ってさ、1日一回でも、コンパクト回数でもなく
   *     テキスト量や紙の量によって自発的にやった方が良くない?
   *     じゃないと1日の途中でも必要になる」
   *
   *   実測 (同日 19:47・秘書の席):
   *     今日の紙        27,996 bytes
   *     記憶に入った分  11,259 bytes
   *     ★差 16,737 bytes が まだ記憶になっていない★
   *
   *   dreaming は SessionStart でしか走らない = ★1 日の途中で書いた分が入らない★。
   *   今日 秘書は 8 ブロック書いたが、記憶になったのは翌日だった。
   *   その間「記憶に無い」が何度も起きた。
   */
  lastDreamPromptBytes?: number;
  /**
   * ★2026-08-02 追加★ 最後に「未記入が溜まっています」と促した turn 番号。
   *
   * ★なぜ bytes でなく turn で間を空けるか★ (代表 同日 20:15
   *   「未記入のテキスト量で促す。22時って概念は最低ラインで頻繁にやっていい」):
   *   条件は ★未記入の量★ (累積) だが、それだけだと溜まっている間 毎ターン鳴る。
   *   ★鳴らす条件は量・鳴らす間隔は turn★ と分けた。
   *   量が減れば (= 記憶にすれば) 止まる。★黙らせる方法が一つしかない形にする。★
   *
   *   直前の版 (lastDreamPromptBytes・差分方式) は、一度 促すと基準が引き直され、
   *   溜まったままでも鳴らなくなった。実測でその作りが見逃していた累積は
   *   秘書の席だけで 94,610 bytes、fleet 合計で約 72 万 bytes。
   */
  lastDreamPromptTurn?: number;
};

export type NenrinState = {
  /** session_id -> 状態。v1 は数値を直接入れていたので、読み出し時に吸収する。 */
  sessions?: Record<string, SessionState>;
  /** hook が黙って諦めた回数。日付ごと。 */
  giveUps?: Record<string, number>;
  [k: string]: unknown;
};

export function readStdin(timeoutMs = 1500): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    setTimeout(() => resolve(data), timeoutMs);
  });
}

export async function readHookInput(): Promise<HookInput> {
  try {
    return JSON.parse((await readStdin()) || "{}") as HookInput;
  } catch {
    return {};
  }
}

export function loadState(): NenrinState {
  try {
    if (existsSync(STATE_PATH)) {
      const raw = JSON.parse(readFileSync(STATE_PATH, "utf8"));
      // v1 は { "<session_id>": <number> } という平たい形だった。
      // v2 の形でなければ、そのまま sessions へ移し替えて互換を保つ。
      if (raw && typeof raw === "object" && !("sessions" in raw)) {
        const sessions: Record<string, SessionState> = {};
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "number") sessions[k] = { lastInjectTokens: v };
        }
        return { sessions };
      }
      return raw as NenrinState;
    }
  } catch {}
  return {};
}

export function saveState(state: NenrinState): boolean {
  try {
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
    return true;
  } catch {
    return false;
  }
}

export function sessionOf(state: NenrinState, sessionId: string): SessionState {
  state.sessions ??= {};
  state.sessions[sessionId] ??= {};
  return state.sessions[sessionId]!;
}

/**
 * 諦めた回数を1つ増やす。
 *
 * 「DB や INBOX に触れなければ黙って諦める」は安全弁として正しいが、
 * 諦めたこと自体を黙ると、効いていないことに永久に気づけない。
 * 記録だけ残し、夜のまとめで表に出す。ここで失敗しても何もしない。
 */
export function recordGiveUp(reason: string): void {
  try {
    const state = loadState();
    state.giveUps ??= {};
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const key = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    state.giveUps[key] = (state.giveUps[key] ?? 0) + 1;
    state[`lastGiveUpReason`] = reason;
    saveState(state);
  } catch {
    // 記録にすら失敗したら、本当に何もできることがない
  }
}
