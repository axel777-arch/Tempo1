const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const userInstall = path.join(os.homedir(), ".dotnet", "dotnet.exe");
const commands = [userInstall, "dotnet"];

for (const command of commands) {
  const result = spawnSync(command, process.argv.slice(2), {
    stdio: "inherit",
    env: process.env,
  });
  if (!result.error) {
    process.exit(result.status ?? 1);
  }
  if (result.error.code !== "ENOENT") {
    console.error(`Unable to launch .NET SDK: ${result.error.message}`);
    process.exit(1);
  }
}

console.error("The .NET 8 SDK is required. Install it from https://dotnet.microsoft.com/download/dotnet/8.0.");
process.exit(1);
