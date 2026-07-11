/**
 * staff.js — スタッフ用スマホページ。
 * 名前を入力してゲーム開始（レシートの PLAYER 名になる）、リセット、レシート再印刷。
 * ハブへ control / reprint を送るだけで、ゲームの権威は projector.js のまま。
 * 名前入力にスマホの IME を使うためのページ（Pi のキオスクには日本語 IME が無い）。
 */
import { connect } from "./net.js";

const connEl = document.getElementById("conn");
const input = document.getElementById("player");
const noteEl = document.getElementById("note");
const btnStart = document.getElementById("start");
const btnReset = document.getElementById("reset");
const btnReprint = document.getElementById("reprint");

const net = connect({
  role: "staff",
  onOpen: () => setConn(true),
  onClose: () => setConn(false),
  onMessage: () => {},   // 受信は使わない（送信専用）
});

function setConn(ok) {
  connEl.textContent = ok ? "接続OK" : "未接続";
  connEl.className = ok ? "ok" : "ng";
  for (const b of [btnStart, btnReset, btnReprint]) b.disabled = !ok;
}
setConn(false);

let noteTimer = null;
function flash(text) {
  noteEl.textContent = text;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { noteEl.innerHTML = "&nbsp;"; }, 2500);
}

function sendOrWarn(obj, okText) {
  if (net.send(obj)) flash(okText);
  else flash("未接続です。少し待ってからもう一度");
}

btnStart.addEventListener("click", () => {
  const player = input.value.trim().slice(0, 20);
  sendOrWarn(
    { type: "control", action: "start", player },
    player ? `${player} さんでスタート！` : "ゲストでスタート！"
  );
  input.value = "";
  input.blur();
});

// 入力欄で Enter（IME の「開く/Go」）でもスタートできるように
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    btnStart.click();
  }
});

btnReset.addEventListener("click", () => {
  sendOrWarn({ type: "control", action: "reset" }, "リセットしました");
});

btnReprint.addEventListener("click", () => {
  sendOrWarn({ type: "reprint" }, "直近のレシートを再印刷します");
});
