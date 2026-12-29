/** @jest-environment node */
import { assembleSyllable, parseSyllableStroke } from "../src/syllableStroke";
import { handleEmilySymbol } from "../src/emilySymbols";
import {
  buildEmilyStroke,
  buildSingleSyllableStroke,
} from "../src/touchKeyboard";

describe("touchKeyboard canonical stroke encoders", () => {
  test.each([
    [{ onsetCode: "w", vowel: "iê/ia", coda: "n", tone: 6 }, "quyết"],
    [{ onsetCode: "ng", vowel: "iê/ia", coda: "ng", tone: 0 }, "nghiêng"],
    [{ onsetCode: "z", vowel: "iê/ia", coda: "ng", tone: 1 }, "giếng"],
    [{ onsetCode: "tr", vowel: "ưa/ươ", coda: "ng", tone: 2 }, "trường"],
    [
      { onsetCode: "h", onGlide: true, vowel: "a", coda: "ng", tone: 2 },
      "hoàng",
    ],
    [{ onsetCode: "m", vowel: "ă", coda: "j", tone: 1 }, "máy"],
    [{ onsetCode: "m", vowel: "a", coda: "j", tone: 0 }, "mai"],
    [{ onsetCode: "0", vowel: "iê/ia", coda: "n", tone: 1 }, "yến"],
    [{ onsetCode: "dd", vowel: "e", coda: "m", tone: 7 }, "đẹp"],
    [{ onsetCode: "t", vowel: "a", coda: "", tone: 0, capitalize: true }, "Ta"],
  ])("buildSingleSyllableStroke(%o) -> %s", (input, expected) => {
    const stroke = buildSingleSyllableStroke(input);
    expect(stroke).not.toBeNull();
    const parsed = parseSyllableStroke(stroke!);
    expect(parsed).not.toBeNull();
    expect(assembleSyllable(parsed!)).toBe(expected);
  });

  test("buildSingleSyllableStroke rejects stop tones without compatible coda", () => {
    expect(
      buildSingleSyllableStroke({
        onsetCode: "m",
        vowel: "a",
        coda: "",
        tone: 6,
      }),
    ).toBeNull();
    expect(
      buildSingleSyllableStroke({
        onsetCode: "m",
        vowel: "a",
        coda: "j",
        tone: 7,
      }),
    ).toBeNull();
    expect(
      buildSingleSyllableStroke({
        onsetCode: "m",
        vowel: "a",
        coda: "w",
        tone: 6,
      }),
    ).toBeNull();
  });

  test("buildEmilyStroke round-trips through handleEmilySymbol", () => {
    const period = handleEmilySymbol(
      buildEmilyStroke({ pattern: "R", variant: 0, attach: "none" }),
    );
    expect(period?.value).toBe(".");
    expect(period?.leftSpace).toBe(false);
    expect(period?.rightSpace).toBe(false);

    const ellipsis = handleEmilySymbol(
      buildEmilyStroke({ pattern: "R", variant: 3, attach: "right" }),
    );
    expect(ellipsis?.value).toBe("…");
    expect(ellipsis?.leftSpace).toBe(false);
    expect(ellipsis?.rightSpace).toBe(true);

    const eq3 = handleEmilySymbol(
      buildEmilyStroke({
        pattern: "PBLG",
        variant: 0,
        attach: "both",
        repeat: 3,
      }),
    );
    expect(eq3?.value).toBe("===");
    expect(eq3?.leftSpace).toBe(true);
    expect(eq3?.rightSpace).toBe(true);

    const retroDel = handleEmilySymbol(
      buildEmilyStroke({ pattern: "", variant: 1 }),
    );
    expect(retroDel?.retroSpace).toBe("delete");

    const retroIns = handleEmilySymbol(
      buildEmilyStroke({ pattern: "", variant: 2 }),
    );
    expect(retroIns?.retroSpace).toBe("insert");

    const capNext = handleEmilySymbol(
      buildEmilyStroke({ pattern: "", capNext: true }),
    );
    expect(capNext?.capNext).toBe(true);
  });
});
