/**
 * 薄い WebSocket ヘルパー。自動再接続つき。
 * projector.js / poi.js の両方から使う。
 */
export function connect({ role, markerId = null, onMessage, onOpen, onClose }) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const url = `${proto}://${location.host}/ws`;
  let ws = null;
  let closed = false;

  function open() {
    ws = new WebSocket(url);
    ws.onopen = () => {
      send({ type: "join", role, markerId });
      onOpen && onOpen();
    };
    ws.onmessage = (e) => {
      let data;
      try { data = JSON.parse(e.data); } catch { return; }
      onMessage(data);
    };
    ws.onclose = () => {
      onClose && onClose();
      if (!closed) setTimeout(open, 1000);
    };
    ws.onerror = () => { try { ws.close(); } catch {} };
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  open();
  return {
    send,
    close() { closed = true; if (ws) ws.close(); },
    get connected() { return ws && ws.readyState === WebSocket.OPEN; },
  };
}
