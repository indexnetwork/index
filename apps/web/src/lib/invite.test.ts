import { describe, expect, it } from "vitest";

import { wantedInviteParts } from "./invite";

const people = [{ name: "Ada Kaya", line: "is raising a seed round." }, { name: "Tomas Ruiz", line: "wants infra investors" }];

describe("the invite Index sends to a contact, as the page shows it", () => {
  it("is from an Index agent, for the sender, and names each person with what they want", () => {
    const parts = wantedInviteParts({ name: "Jonas Meyer", people, senderName: "Sam Example" });
    expect(parts.hello).toBe("Hi Jonas,");
    expect(parts.intro).toBe("I'm an agent on Index. Sam Example thinks you should be here: a few people on Index are looking for someone like you:");
    expect(parts.people).toEqual([{ first: "Ada", rest: "is raising a seed round" }, { first: "Tomas", rest: "wants infra investors" }]);
    expect(parts.from).toBe("From Sam:");
  });

  it("follows how many people are named", () => {
    expect(wantedInviteParts({ name: "Jonas", people: people.slice(0, 1), senderName: "Sam" }).intro).toContain("someone on Index is looking for someone like you:");
    const nobody = wantedInviteParts({ name: "Jonas", people: [], senderName: "Sam" });
    expect(nobody.intro).toContain("people on Index are looking for someone like you.");
    expect(nobody.people).toEqual([]);
  });

  it("still reads without a name on either side, and keeps a full name that has no line", () => {
    const parts = wantedInviteParts({ name: null, people: [{ name: "Ada Kaya", line: " " }], senderName: null });
    expect(parts.hello).toBe("Hi,");
    expect(parts.intro).toContain("Someone you know thinks you should be here");
    expect(parts.people).toEqual([{ first: "Ada Kaya", rest: "" }]);
  });
});
