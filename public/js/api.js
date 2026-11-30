// Talks to the server: REST calls + the live WebSocket connection.
const API = (() => {
  let socket = null;

  async function request(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // Keeps a WebSocket open (and reconnects if it drops)
  function connect(onMessage, onStatus) {
    let retry = 1000;
    function open() {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${location.host}`);
      socket = ws;
      ws.onopen = () => {
        retry = 1000;
        onStatus(true);
      };
      ws.onclose = () => {
        onStatus(false);
        setTimeout(open, retry);
        retry = Math.min(retry * 1.5, 8000);
      };
      ws.onmessage = (e) => {
        try {
          onMessage(JSON.parse(e.data));
        } catch (err) {
          console.error('Bad message', err);
        }
      };
    }
    open();
  }

  // Sends a message over the WebSocket (used for GPS). Returns false if it is not connected.
  function send(obj) {
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  return {
    get: (url) => request('GET', url),
    post: (url, body) => request('POST', url, body || {}),
    send,
    connect,
  };
})();