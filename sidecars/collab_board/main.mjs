import { startBoardServer } from '../../board/server.mjs';

startBoardServer().then((info) => {
  if (info?.mode === 'standalone') {
    console.error(`[agent-collab] standalone board listening on ${info.url}`);
  }
});
