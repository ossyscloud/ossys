// The S3 signer (Signature Version 4) against AWS's published examples, and its MD5.
//
// The vectors are AWS's own: "get-vanilla" of the generic SigV4 test suite (service "service", us-east-1,
// 20150830T123600Z, the suite's example key), and the GET Object example of the S3 documentation ("Signature
// Calculations for the Authorization Header", examplebucket, 20130524T000000Z, the documentation's example key). They were
// written here from memory of those documents, not fetched, and pass, which an error in either would not.
import { describe, expect, it } from "vitest";
import { canonicalQuery, md5, parseS3Settings, S3Bucket, s3CorsRule, s3Refusal, signV4, uriEncode } from "../src/s3.ts";

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const sig = (auth: string) => /Signature=([0-9a-f]{64})/.exec(auth)?.[1];

describe("SigV4", () => {
  it("signs the test suite's get-vanilla", async () => {
    const h = await signV4({
      method: "GET", host: "example.amazonaws.com", path: "/", query: [], headers: {}, payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      region: "us-east-1", service: "service", keyId: "AKIDEXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", now: Date.UTC(2015, 7, 30, 12, 36, 0), noContentHeader: true,
    });
    expect(h.authorization).toBe("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });

  it("signs the S3 documentation's GET Object with a Range", async () => {
    const h = await signV4({
      method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/test.txt", query: [], headers: { Range: "bytes=0-9" },
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", region: "us-east-1", service: "s3",
      keyId: "AKIAIOSFODNN7EXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", now: Date.UTC(2013, 4, 24),
    });
    expect(h.authorization).toContain("SignedHeaders=host;range;x-amz-content-sha256;x-amz-date");
    expect(sig(h.authorization!)).toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
    expect(h.host).toBeUndefined();
  });

  it("encodes as SigV4 wants", () => {
    expect(uriEncode("a b/c~d*é", true)).toBe("a%20b/c~d%2A%C3%A9");
    expect(uriEncode("a/b")).toBe("a%2Fb");
    expect(canonicalQuery([["prefix", "x y/"], ["list-type", "2"], ["delimiter", "/"]])).toBe("delimiter=%2F&list-type=2&prefix=x%20y%2F");
  });
});

describe("MD5", () => {
  it("gives RFC 1321's answers", () => {
    const e = new TextEncoder();
    expect(hex(md5(e.encode("")))).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(hex(md5(e.encode("abc")))).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(hex(md5(e.encode("12345678901234567890123456789012345678901234567890123456789012345678901234567890")))).toBe("57edf4a22be3c955ac49da2e2107b67a");
  });
});

describe("settings and refusals", () => {
  it("reads settings and refuses what is wrong", () => {
    expect(parseS3Settings(JSON.stringify({ endpoint: "https://s3.example.com/", bucket: "my-bucket", region: "x", keyId: "k", secret: "s", prefix: "/a//b/" })))
      .toMatchObject({ endpoint: "https://s3.example.com", bucket: "my-bucket", prefix: "a/b", style: "path" });
    expect(parseS3Settings(JSON.stringify({ endpoint: "http://s3.example.com", bucket: "my-bucket", keyId: "k", secret: "s" }))).toBe("the endpoint begins with https://");
    expect(parseS3Settings(JSON.stringify({ endpoint: "https://s3.example.com", bucket: "B", keyId: "k", secret: "s" }))).toMatch(/bucket/);
    // (The folder in the bucket is plain names, which the page's question shows: no words, no other characters, not too long.)
    for (const prefix of ["my files are safe here", "a/<b>", "x".repeat(257)]) expect(parseS3Settings(JSON.stringify({ endpoint: "https://s3.example.com", bucket: "my-bucket", keyId: "k", secret: "s", prefix }))).toMatch(/^the folder in the bucket/);
    expect(parseS3Settings(JSON.stringify({ endpoint: "https://s3.example.com", bucket: "my-bucket", keyId: "k", secret: "s", prefix: "ossys/home_1.2-x+%~" }))).toMatchObject({ prefix: "ossys/home_1.2-x+%~" });
    // (Never the site's own address, nor its sandbox's; http only for this computer.)
    expect(parseS3Settings(JSON.stringify({ endpoint: "https://os.example", bucket: "my-bucket", keyId: "k", secret: "s" }), ["https://os.example"])).toMatch(/not this site's own/);
    expect(parseS3Settings(JSON.stringify({ endpoint: "http://localhost:4194", bucket: "my-bucket", keyId: "k", secret: "s" }))).toMatchObject({ endpoint: "http://localhost:4194" });
    expect(parseS3Settings(JSON.stringify({ endpoint: "https://s3.example.com", bucket: "my-bucket", keyId: "k", secret: "s", ifMatch: false, ifNoneMatch: true }))).toMatchObject({ ifMatch: false, ifNoneMatch: true });
  });
  it("says each refusal in CloudFS's words", () => {
    expect(s3Refusal(403, "SignatureDoesNotMatch", "m", "b")).toMatchObject({ kind: "auth" });
    expect(s3Refusal(403, "AccessDenied", "Transaction cap exceeded", "b")).toMatchObject({ kind: "busy", over: true });
    expect(s3Refusal(503, "SlowDown", "Please reduce your request rate.", "b")).toMatchObject({ kind: "busy" });
    expect(s3Refusal(503, "SlowDown", "Please reduce your request rate.", "b").over).toBeUndefined();
    expect(s3Refusal(412, "PreconditionFailed", "", "b").summary).toBe("path/conflict/file");
    expect(s3Refusal(404, "NoSuchBucket", "", "b")).toMatchObject({ kind: "auth" });
    expect(s3Refusal(403, "RequestTimeTooSkewed", "", "b", "2026-12-23T10:00:00Z", Date.parse("2026-12-23T09:50:00Z")).skew).toBe(600_000);
  });
  it("gives the CORS rule for the site in each form, every header named (a literal * does not cover Authorization)", () => {
    const s3 = JSON.parse(s3CorsRule("https://os.example", "r2"))[0], b2 = JSON.parse(s3CorsRule("https://os.example", "b2"))[0];
    expect(s3).toMatchObject({ AllowedOrigins: ["https://os.example"], ExposeHeaders: expect.arrayContaining(["ETag", "x-amz-bucket-region"]) });
    expect(b2).toMatchObject({ allowedOrigins: ["https://os.example"], exposeHeaders: expect.arrayContaining(["ETag"]) });
    for (const h of ["authorization", "content-type", "content-md5", "range", "if-match", "if-none-match", "x-amz-date", "x-amz-content-sha256", "x-amz-copy-source"]) {
      expect(s3.AllowedHeaders).toContain(h);
      expect(b2.allowedHeaders).toContain(h);
    }
    expect(s3.AllowedHeaders).not.toContain("*");
  });
  it("reads a listing whose names hold references beyond Unicode, says a wrong region, and takes a redirect as one", async () => {
    const settings = async () => JSON.stringify({ endpoint: "https://s3.example.com", region: "us-east-1", bucket: "my-bucket", keyId: "k", secret: "s" });
    const xml = `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a&#x110000;&#xD800;b&amp;.txt</Key><ETag>"e"</ETag><Size>1</Size><LastModified>2026-12-23T00:00:00Z</LastModified></Contents></ListBucketResult>`;
    const listed = await new S3Bucket(async () => new Response(xml), settings, async () => {}).listDir("");
    expect(listed.map((e) => e.name)).toEqual(["a\ufffd\ufffdb&.txt"]);
    const wrong = new S3Bucket(async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403, headers: { "x-amz-bucket-region": "eu-west-2" } }), settings, async () => {});
    await expect(wrong.listDir("")).rejects.toMatchObject({ kind: "auth", summary: expect.stringMatching(/region eu-west-2, not us-east-1/) });
    const moved = new S3Bucket(async () => new Response(null, { status: 301 }), settings, async () => {});
    await expect(moved.metadata("/a.txt")).rejects.toMatchObject({ kind: "auth", summary: expect.stringMatching(/^region: /) });
  });
});
