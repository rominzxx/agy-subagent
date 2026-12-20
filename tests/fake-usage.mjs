// Fake `agy --print /usage` for tests.
import fs from "node:fs";

if (process.env.FAKE_USAGE_COUNT_FILE) {
  fs.appendFileSync(process.env.FAKE_USAGE_COUNT_FILE, "x");
}
if (process.env.FAKE_USAGE_HANG === "1") {
  setTimeout(() => {}, 60_000);
} else if (process.env.FAKE_USAGE_EXIT) {
  process.exit(Number(process.env.FAKE_USAGE_EXIT));
} else {
  process.stdout.write(
    process.env.FAKE_USAGE_FILE ? fs.readFileSync(process.env.FAKE_USAGE_FILE, "utf8") : "",
  );
}
