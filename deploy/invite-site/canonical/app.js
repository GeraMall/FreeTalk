const [, , roomPart = ''] = globalThis.location.pathname.split('/');
const roomCode = roomPart.toUpperCase();
if (/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{12}$/.test(roomCode)) {
  globalThis.document.getElementById('room-code').textContent = roomCode;
  const web = globalThis.document.getElementById('open-web');
  web.href = `/app/?join=${roomCode}`;
  web.hidden = false;
  const app = globalThis.document.getElementById('open-app');
  app.href = `freetalk://join/${roomCode}`;
  app.hidden = false;
} else {
  globalThis.document.getElementById('status').textContent =
    'В ссылке нет действительного кода комнаты.';
}
