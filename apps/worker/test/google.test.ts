import { describe, expect, it } from "vitest";
import { matchProperty, pageFilter, pagePath } from "../src/google";
import { alpha2 } from "../src/iso3";

describe("pagePath", () => {
  it("turns this site's URLs into dashboard paths, on any scheme and on www", () => {
    expect(pagePath("https://example.com/", "example.com")).toEqual({ path: "/", local: true });
    expect(pagePath("https://www.example.com/pricing?x=1", "example.com")).toEqual({ path: "/pricing?x=1", local: true });
    expect(pagePath("http://example.com/a/b", "example.com")).toEqual({ path: "/a/b", local: true });
  });
  it("keeps the host for other hosts in a domain property", () => {
    expect(pagePath("https://blog.example.com/post", "example.com")).toEqual({ path: "blog.example.com/post", local: false });
  });
  it("passes through things that aren't URLs", () => {
    expect(pagePath("not a url", "example.com")).toEqual({ path: "not a url", local: false });
  });
});

describe("alpha2", () => {
  it("maps Search Console's alpha-3 country codes", () => {
    expect(alpha2("gbr")).toBe("GB");
    expect(alpha2("usa")).toBe("US");
    expect(alpha2("ind")).toBe("IN");
    expect(alpha2("deu")).toBe("DE");
    expect(alpha2("xkk")).toBe("XK");
  });
  it("returns empty for unknown codes", () => {
    expect(alpha2("zzz")).toBe("");
  });
});

describe("matchProperty", () => {
  it("prefers the site's own property", () => {
    expect(matchProperty("blog.example.com", ["sc-domain:example.com", "https://blog.example.com/"])).toBe("https://blog.example.com/");
    expect(matchProperty("example.com", ["https://www.example.com/", "sc-domain:example.com"])).toBe("sc-domain:example.com");
  });
  it("falls back to the nearest parent's domain property for a subdomain", () => {
    expect(matchProperty("blog.example.com", ["sc-domain:example.com"])).toBe("sc-domain:example.com");
    expect(matchProperty("a.b.example.com", ["sc-domain:example.com", "sc-domain:b.example.com"])).toBe("sc-domain:b.example.com");
  });
  it("never uses a parent's URL-prefix property, another domain or a bare top-level domain", () => {
    expect(matchProperty("blog.example.com", ["https://example.com/", "sc-domain:notexample.com", "sc-domain:com"])).toBeNull();
    expect(matchProperty("example.com", ["sc-domain:com", "sc-domain:blog.example.com"])).toBeNull();
  });
});

describe("pageFilter", () => {
  it("leaves a site's own property whole", () => {
    expect(pageFilter("example.com", "sc-domain:example.com")).toBeNull();
    expect(pageFilter("example.com", "https://example.com/")).toBeNull();
  });
  it("keeps a parent property's figures to the site's own pages", () => {
    const re = new RegExp(pageFilter("blog.example.com", "sc-domain:example.com")!);
    expect(re.test("https://blog.example.com/post")).toBe(true);
    expect(re.test("https://example.com/blog.example.com/")).toBe(false);
    expect(re.test("https://blogxexample.com/")).toBe(false);
    expect(re.test("https://blog.example.com.evil.net/")).toBe(false);
  });
  it("matches one page exactly", () => {
    const re = new RegExp(pageFilter("blog.example.com", "sc-domain:example.com", "/a.b")!);
    expect(re.test("https://www.blog.example.com/a.b")).toBe(true);
    expect(re.test("https://blog.example.com/a.b/c")).toBe(false);
  });
});
