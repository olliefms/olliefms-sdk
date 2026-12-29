import { describe, expect, it } from "vitest";
import { trimSlashes } from "../src/util.js";

describe("trimSlashes", () => {
  it("takes off the slashes at the end, and only those", () => {
    expect(trimSlashes("https://f.example.com//")).toBe("https://f.example.com");
    expect(trimSlashes("https://f.example.com/a/b")).toBe("https://f.example.com/a/b");
    expect(trimSlashes("///")).toBe("");
    expect(trimSlashes("")).toBe("");
  });
});
