import { describe, expect, it } from "vitest";
import { ago, gist, moveWords } from "./live-wire";

describe("live wire", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");

  it("says how long ago, short", () => {
    expect(ago("2026-11-29T11:59:30Z", now)).toBe("now");
    expect(ago("2026-11-29T11:56:00Z", now)).toBe("4m");
    expect(ago("2026-11-29T09:00:00Z", now)).toBe("3h");
    expect(ago("2026-11-27T12:00:00Z", now)).toBe("2d");
    expect(ago("2026-11-01T12:00:00Z", now)).toBe("4w");
    expect(ago("2026-11-29T12:05:00Z", now)).toBe("now");
  });

  it("keeps one whole sentence, skipping pleasantries", () => {
    expect(gist("Thank you for reaching out. Seref is focused on in-person networking while traveling to San Francisco next month. Will Zach be in SF?"))
      .toBe("Seref is focused on in-person networking while traveling to San Francisco next month.");
    expect(gist("Zach is building cosign, a professional network. Would Seref be open to it?")).toBe("Zach is building cosign, a professional network.");
    expect(gist("Thanks!")).toBe("Thanks!");
    expect(gist("no punctuation at all")).toBe("no punctuation at all");
  });

  it("words a move from either side", () => {
    expect(moveWords("counter", true)).toEqual({ before: "your agent replied to ", after: "'s agent" });
    expect(moveWords("propose", false)).toEqual({ before: "", after: "'s agent wrote" });
  });
});
