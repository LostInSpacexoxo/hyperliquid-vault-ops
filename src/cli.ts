#!/usr/bin/env node
import { print, run } from "./commands.js";
import { InputError } from "./plans.js";

const args = process.argv.slice(2);
try {
	print(args, await run(args));
} catch (error) {
	// SDK and transport errors may include request details. Never echo them.
	console.error(
		error instanceof InputError
			? error.message
			: "Operation failed. Check network, account and journal before retrying.",
	);
	process.exitCode = 1;
}
