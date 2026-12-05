export const IPC = Object.freeze({
  DAEMON_START: 'ocb:daemon:start',
  DAEMON_STOP: 'ocb:daemon:stop',
  DAEMON_STATUS: 'ocb:daemon:status',
  ADMIN_OPEN: 'ocb:admin:open',
  LOGS_OPEN: 'ocb:logs:open',
  AUTOSTART_GET: 'ocb:autostart:get',
  AUTOSTART_SET: 'ocb:autostart:set',
  STATE_GET: 'ocb:state:get',
  STATE_CHANGED: 'ocb:state-changed',
  APP_QUIT: 'ocb:app:quit',
})
