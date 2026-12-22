# Architecture

This service is a stateless CSV validation boundary, not a bulk importer. The HTTP layer enforces media type and byte limits before handing input to a small RFC-4180-style CSV state machine. That parser supports quoted delimiters, escaped quotes, CRLF, and quoted multiline fields while enforcing cell, column, and row bounds.

The validator normalizes header names, verifies each dataset schema, then checks required values, duplicate row identifiers, coordinates, circuit endpoint differences/status/bandwidth, link endpoints, measurement values, and timestamps. Diagnostics include source line/row, field, stable code, and human-readable text. The response caps diagnostic detail while retaining the total count and a truncation flag. No uploaded records or files are stored.

```text
HTTP upload -> content type + byte bound -> CSV parser -> dataset schema -> row checks -> bounded diagnostics
```

Four independent datasets are supported: circuits, sites, links, and measurements. Because imports are isolated, foreign identifiers are not resolved against another file or an external network inventory. Authentication, durable import jobs, and applying accepted rows are outside this validator's scope.
