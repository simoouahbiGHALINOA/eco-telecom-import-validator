import test from "node:test";
import assert from "node:assert/strict";
import { createTelecomServer } from "../dist/server.js";

async function withServer(run) {
  const server = createTelecomServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

const validate = (base, dataset, csv) => fetch(`${base}/api/imports/${dataset}`, {
  method: "POST", headers: { "content-type": "text/csv" }, body: csv,
});

test("all telecom CSV datasets accept valid records and quoted fields", async () => {
  await withServer(async (base) => {
    const datasets = [
      ["circuits", "circuit_id,a_site_id,b_site_id,status,bandwidth_mbps\nc1,s1,s2,active,1000\n"],
      ["sites", "site_id,name,latitude,longitude\ns1,\"North, DC\",45.5,-73.6\n"],
      ["links", "link_id,from_site_id,to_site_id\nl1,s1,s2\n"],
      ["measurements", "measurement_id,circuit_id,measured_at,metric,value,unit\nm1,c1,2026-01-02T03:04:05Z,\"optical, power\",-18.2,dBm\n"],
    ];
    for (const [dataset, csv] of datasets) {
      const response = await validate(base, dataset, csv);
      assert.equal(response.status, 200, dataset);
      const result = await response.json();
      assert.equal(result.validRows, 1, dataset);
      assert.equal(result.invalidRows, 0, dataset);
      assert.equal(result.totalDiagnostics, 0, dataset);
    }
  });
});

test("row diagnostics include source row, field, and stable error codes", async () => {
  await withServer(async (base) => {
    const response = await validate(base, "circuits", "circuit_id,a_site_id,b_site_id,status,bandwidth_mbps\nc1,s1,s1,unknown,0\nc1,s1,s2,active,100\n");
    const result = await response.json();
    assert.equal(result.validRows, 0);
    assert.equal(result.invalidRows, 2);
    assert.ok(result.diagnostics.some((item) => item.line === 2 && item.field === "b_site_id" && item.code === "same_endpoint"));
    assert.ok(result.diagnostics.some((item) => item.line === 2 && item.field === "status" && item.code === "invalid_status"));
    assert.ok(result.diagnostics.some((item) => item.line === 3 && item.code === "duplicate_id"));
  });
});

test("malformed headers, quoting, and unsupported media types are rejected", async () => {
  await withServer(async (base) => {
    assert.equal((await validate(base, "sites", "site_id,name\ns1,A\n")).status, 400);
    assert.equal((await validate(base, "sites", "site_id,name,latitude,longitude\ns1,\"broken,1,2\n")).status, 400);
    assert.equal((await fetch(`${base}/api/imports/sites`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 415);
    assert.equal((await validate(base, "unknown", "a\nb\n")).status, 404);
  });
});

test("upload and row limits are enforced before validation", async () => {
  await withServer(async (base) => {
    const large = "site_id,name,latitude,longitude\n" + "x".repeat(1_000_001);
    assert.equal((await validate(base, "sites", large)).status, 413);
    const tooManyRows = "site_id,name,latitude,longitude\n" + "s,A,0,0\n".repeat(5_001);
    assert.equal((await validate(base, "sites", tooManyRows)).status, 413);
  });
});
