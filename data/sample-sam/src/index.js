// `ms` is not in the Lambda runtime: the import fails unless the build output was deployed.
const ms = require("ms");

exports.handler = async () => ({ twoHoursInMs: ms("2h") });
