const { exec: run } = require('node:child_process');

exports.launch = function launch(command) {
  return run(command);
};
