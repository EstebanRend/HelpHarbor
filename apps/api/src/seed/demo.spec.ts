import { mongoHosts, resetRefusal } from "./demo";

describe("demo reset guard", () => {
  it("reads the hosts of standard and SRV connection strings", () => {
    expect(mongoHosts("mongodb://localhost:27017/helpharbor?replicaSet=rs0")).toEqual(["localhost"]);
    expect(mongoHosts("mongodb://user:p%40ss@127.0.0.1:27031,[::1]:27032/db")).toEqual(["127.0.0.1", "::1"]);
    expect(mongoHosts("mongodb+srv://app:secret@Cluster0.abcde.mongodb.net/helpharbor")).toEqual(["cluster0.abcde.mongodb.net"]);
    expect(() => mongoHosts("postgres://localhost/db")).toThrow(/not a mongodb/);
  });

  it("allows a database on this machine", () => {
    expect(resetRefusal("mongodb://localhost:27017/helpharbor", {}, false)).toBeNull();
    expect(resetRefusal("mongodb://127.0.0.1:27031,[::1]:27032/helpharbor", { NODE_ENV: "development" }, false)).toBeNull();
  });

  it("refuses a remote database unless --allow-remote is given", () => {
    const uri = "mongodb+srv://app:secret@demo.abcde.mongodb.net/helpharbor";
    expect(resetRefusal(uri, {}, false)).toMatch(/demo\.abcde\.mongodb\.net.*--allow-remote/);
    expect(resetRefusal(uri, {}, false)).not.toContain("secret");
    expect(resetRefusal("mongodb://localhost,db.internal:27017/x", {}, false)).toMatch(/db\.internal/);
    expect(resetRefusal(uri, {}, true)).toBeNull();
  });

  it("never resets with NODE_ENV=production, even when remote resets are allowed", () => {
    expect(resetRefusal("mongodb://localhost/helpharbor", { NODE_ENV: "production" }, true)).toMatch(/production/);
  });

  it("refuses connection strings it cannot read", () => {
    expect(resetRefusal("not a uri", {}, true)).toMatch(/not a mongodb/);
  });
});
