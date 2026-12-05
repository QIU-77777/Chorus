export const IPC = Object.freeze({
  DAEMON_START: 'chorus:daemon:start',
  DAEMON_STOP: 'chorus:daemon:stop',
  DAEMON_STATUS: 'chorus:daemon:status',
  ADMIN_OPEN: 'chorus:admin:open',
  LOGS_OPEN: 'chorus:logs:open',
  AUTOSTART_GET: 'chorus:autostart:get',
  AUTOSTART_SET: 'chorus:autostart:set',
  STATE_GET: 'chorus:state:get',
  STATE_CHANGED: 'chorus:state-changed',
  APP_QUIT: 'chorus:app:quit',
})
