# eco-telecom-import-validator

A strict TypeScript HTTP service that validates bounded CSV uploads for telecom circuits, sites, links, and measurements. It returns row- and field-specific diagnostics and does not persist or ingest submitted data.

## Run and verify

```powershell
npm ci
npm run lint
npm run check
npm test
npm run build
npm start
```

The server listens on `127.0.0.1:4173` by default; set `PORT` to change it. Runtime uses Node.js built-ins only.

## CSV validation API

`POST /api/imports/{circuits|sites|links|measurements}` accepts `Content-Type: text/csv; charset=utf-8`. The first line is the header row. Header names are case-insensitive; required columns are:

| Dataset | Required columns |
| --- | --- |
| `circuits` | `circuit_id,a_site_id,b_site_id,status,bandwidth_mbps` |
| `sites` | `site_id,name,latitude,longitude` |
| `links` | `link_id,from_site_id,to_site_id` |
| `measurements` | `measurement_id,circuit_id,measured_at,metric,value,unit` |

Example:

```powershell
curl.exe -X POST -H "Content-Type: text/csv" --data-binary "circuit_id,a_site_id,b_site_id,status,bandwidth_mbps`nc1,site-a,site-b,active,1000" http://127.0.0.1:4173/api/imports/circuits
```

A successful validation returns `totalRows`, `validRows`, `invalidRows`, `totalDiagnostics`, and diagnostics with CSV `row`/`line`, `field`, stable `code`, and message. Invalid data rows produce diagnostics in a `200` response; malformed CSV or headers return a 4xx status. CSV quoting, escaped quotes, and embedded newlines are supported.

Input is bounded to 1,000,000 bytes, 5,000 data rows, 32 columns, 4,096 characters per cell, and 1,000 returned diagnostics. Coordinates and numeric values are range-checked, circuit status is enumerated, timestamps are parsed, and IDs must be unique within the uploaded file. Since each file is validated independently, references such as `circuit_id` and `site_id` are checked for presence but not against a live inventory.

See [architecture](docs/architecture.md) and the [project page](docs/index.html). `.github/workflows/pages.yml` publishes `docs/` to GitHub Pages when Actions is enabled; the configured Pages source is `main`/`docs`.
