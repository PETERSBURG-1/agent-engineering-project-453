import { describe, expect, test } from "vitest";
import { searchUrl } from "../public/api.js";
import { searchProducts } from "../src/search.ts";

describe("search contract", () => {
  test("client searchUrl uses q and server filters matching products", () => {
    const url = searchUrl("Книга");
    expect(url).toBe("/api/search?q=%D0%9A%D0%BD%D0%B8%D0%B3%D0%B0");
    const params = new URL(url, "http://localhost").searchParams;
    expect(searchProducts(params).map((p) => p.id)).toEqual([1]);
  });

  test("missing q returns an empty result instead of a 500", () => {
    expect(searchProducts(new URLSearchParams())).toEqual([]);
  });

  test("case-insensitive search and no-match behavior", () => {
    expect(searchProducts(new URLSearchParams({ q: "бЛоКнОт" })).map((p) => p.id)).toEqual([2]);
    expect(searchProducts(new URLSearchParams({ q: "not-a-product-739" }))).toEqual([]);
  });
});
