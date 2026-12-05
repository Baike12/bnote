import { describe, expect, it } from "vitest";
import { formatMaterialWhen, MATERIAL_KIND_LABEL, materialDetail } from "./materialLabels";

describe("materialLabels", () => {
  it("names the three kinds for the row tag", () => {
    expect(MATERIAL_KIND_LABEL.pdf).toBe("PDF");
    expect(MATERIAL_KIND_LABEL.url).toBe("网页");
    expect(MATERIAL_KIND_LABEL.weread).toBe("微信读书");
  });

  it("the detail is the vault path, the URL, or when a book was last read", () => {
    const at = new Date(2026, 4, 6, 9, 5).getTime();
    expect(
      materialDetail({ kind: "pdf", path: "/v/a.pdf", relPath: "pdfs/a.pdf", title: "A", at }),
    ).toBe("pdfs/a.pdf");
    expect(materialDetail({ kind: "url", url: "https://a.dev", title: "A", at })).toBe(
      "https://a.dev",
    );
    expect(
      materialDetail({ kind: "weread", url: "https://weread.qq.com/web/reader/a", title: "A", at }),
    ).toBe(formatMaterialWhen(at));
  });

  it("formats a book's time by how close it is: today → HH:mm, this year → month/day, older → year", () => {
    expect(formatMaterialWhen(0)).toBe("");
    const today = new Date();
    today.setHours(9, 5, 0, 0);
    expect(formatMaterialWhen(today.getTime())).toBe("09:05");

    const year = new Date().getFullYear();
    // A fixed day of this year that is not today (Jan 1 except on Jan 1).
    const now = new Date();
    const thisYear =
      now.getMonth() === 0 && now.getDate() === 1
        ? new Date(year, 0, 2, 12, 0)
        : new Date(year, 0, 1, 12, 0);
    expect(formatMaterialWhen(thisYear.getTime())).toBe(
      `${thisYear.getMonth() + 1}月${thisYear.getDate()}日`,
    );

    const older = new Date(year - 1, 4, 6, 12, 0);
    expect(formatMaterialWhen(older.getTime())).toBe(`${year - 1}/5/6`);
  });
});
