// Request size limits shared by server.js and the two routers.
// A message can carry attachments as base64 (about a third larger than the file itself).
const MESSAGE_BODY_LIMIT = '20mb';
const MESSAGE_PATH = /^\/(api|webapi)\/threads\/[^/]+\/messages\/?$/i;

module.exports = { MESSAGE_BODY_LIMIT, MESSAGE_PATH };
