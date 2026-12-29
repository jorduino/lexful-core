import { expect, test } from "bun:test";
import { VERSION } from "../src/index.ts";

test("package loads", () => {
	expect(VERSION).toBe("0.1.0");
});
