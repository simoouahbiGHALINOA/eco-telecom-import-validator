import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

export const CSV_LIMITS = {
  maxBytes: 1_000_000,
  maxRows: 5_000,
  maxColumns: 32,
  maxCellLength: 4_096,
  maxDiagnostics: 1_000,
} as const;

export type Dataset = "circuits" | "sites" | "links" | "measurements";
export interface RowDiagnostic {
  row: number;
  line: number;
  field: string;
  code: string;
  message: string;
}
interface CsvRow { line: number; cells: string[] }

class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

async function readCsv(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > CSV_LIMITS.maxBytes) throw new ApiError(413, `CSV exceeds ${CSV_LIMITS.maxBytes} bytes`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseCsv(source: string): CsvRow[] {
  const text = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const records: CsvRow[] = [];
  let cells: string[] = [];
  let field = "";
  let inQuotes = false;
  let quoteClosed = false;
  let line = 1;
  let rowLine = 1;

  const addCell = () => {
    if (cells.length >= CSV_LIMITS.maxColumns) throw new ApiError(413, `CSV exceeds ${CSV_LIMITS.maxColumns} columns`);
    cells.push(field);
    field = "";
    quoteClosed = false;
  };
  const addRecord = () => {
    addCell();
    if (cells.some((cell) => cell.trim() !== "")) {
      records.push({ line: rowLine, cells });
      if (records.length > CSV_LIMITS.maxRows + 1) throw new ApiError(413, `CSV exceeds ${CSV_LIMITS.maxRows} data rows`);
    }
    cells = [];
  };

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === undefined) continue;
    if (inQuotes) {
      if (character === '"') {
        if (text[index + 1] === '"') { field += '"'; index += 1; }
        else { inQuotes = false; quoteClosed = true; }
      } else {
        field += character;
        if (character === "\n") line += 1;
      }
      if (field.length > CSV_LIMITS.maxCellLength) throw new ApiError(413, `CSV cell exceeds ${CSV_LIMITS.maxCellLength} characters`);
      continue;
    }
    if (quoteClosed && character !== "," && character !== "\r" && character !== "\n") {
      throw new ApiError(400, `unexpected character after closing quote on line ${line}`);
    }
    if (character === '"') {
      if (field.length !== 0) throw new ApiError(400, `unexpected quote on line ${line}`);
      inQuotes = true;
    } else if (character === ",") {
      addCell();
    } else if (character === "\n" || character === "\r") {
      addRecord();
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      line += 1;
      rowLine = line;
    } else {
      field += character;
      if (field.length > CSV_LIMITS.maxCellLength) throw new ApiError(413, `CSV cell exceeds ${CSV_LIMITS.maxCellLength} characters`);
    }
  }
  if (inQuotes) throw new ApiError(400, `unterminated quoted field on line ${rowLine}`);
  if (field.length > 0 || cells.length > 0 || quoteClosed) addRecord();
  return records;
}

class DiagnosticCollector {
  readonly diagnostics: RowDiagnostic[] = [];
  total = 0;
  add(diagnostic: RowDiagnostic): void {
    this.total += 1;
    if (this.diagnostics.length < CSV_LIMITS.maxDiagnostics) this.diagnostics.push(diagnostic);
  }
  get truncated(): boolean { return this.total > this.diagnostics.length; }
}

const REQUIRED_HEADERS: Record<Dataset, string[]> = {
  circuits: ["circuit_id", "a_site_id", "b_site_id", "status", "bandwidth_mbps"],
  sites: ["site_id", "name", "latitude", "longitude"],
  links: ["link_id", "from_site_id", "to_site_id"],
  measurements: ["measurement_id", "circuit_id", "measured_at", "metric", "value", "unit"],
};
const IDENTIFIER_FIELD: Record<Dataset, string> = {
  circuits: "circuit_id", sites: "site_id", links: "link_id", measurements: "measurement_id",
};

function diagnostic(collector: DiagnosticCollector, row: CsvRow, field: string, code: string, message: string): void {
  collector.add({ row: row.line, line: row.line, field, code, message });
}

function validateRows(dataset: Dataset, csvRows: CsvRow[]) {
  if (csvRows.length === 0) throw new ApiError(400, "CSV must include a header row");
  const collector = new DiagnosticCollector();
  const headerRow = csvRows[0];
  if (!headerRow) throw new ApiError(400, "CSV must include a header row");
  const headers = headerRow.cells.map((cell) => cell.trim().toLowerCase());
  const headerPositions = new Set<string>();
  for (const header of headers) {
    if (!header) diagnostic(collector, headerRow, "header", "empty_header", "Column names cannot be empty");
    else if (headerPositions.has(header)) diagnostic(collector, headerRow, header, "duplicate_header", "Column name appears more than once");
    headerPositions.add(header);
  }
  for (const required of REQUIRED_HEADERS[dataset]) {
    if (!headerPositions.has(required)) diagnostic(collector, headerRow, required, "missing_header", "Required column is missing");
  }
  if (collector.total > 0) throw new ApiError(400, `invalid CSV header: ${collector.diagnostics.map((item) => item.field + " " + item.message).join("; ")}`);

  const seen = new Set<string>();
  let validRows = 0;
  const rows = csvRows.slice(1);
  for (const row of rows) {
    const errorsBefore = collector.total;
    if (row.cells.length !== headers.length) {
      diagnostic(collector, row, "row", "column_count", `Expected ${headers.length} columns, received ${row.cells.length}`);
    }
    const values: Record<string, string> = {};
    headers.forEach((header, index) => { values[header] = (row.cells[index] ?? "").trim(); });
    for (const field of REQUIRED_HEADERS[dataset]) {
      if (!values[field]) diagnostic(collector, row, field, "required", "Value is required");
    }
    const identifierField = IDENTIFIER_FIELD[dataset];
    const identifier = values[identifierField] ?? "";
    if (identifier) {
      if (seen.has(identifier)) diagnostic(collector, row, identifierField, "duplicate_id", "Identifier is duplicated in this file");
      seen.add(identifier);
    }

    if (dataset === "circuits") {
      if (values.a_site_id && values.a_site_id === values.b_site_id) diagnostic(collector, row, "b_site_id", "same_endpoint", "Circuit endpoints must be different sites");
      if (values.status && !["planned", "active", "suspended", "decommissioned"].includes(values.status.toLowerCase())) {
        diagnostic(collector, row, "status", "invalid_status", "Status must be planned, active, suspended, or decommissioned");
      }
      const bandwidth = Number(values.bandwidth_mbps);
      if (values.bandwidth_mbps && (!Number.isFinite(bandwidth) || bandwidth <= 0)) diagnostic(collector, row, "bandwidth_mbps", "invalid_number", "Bandwidth must be a positive number");
    } else if (dataset === "sites") {
      for (const [field, minimum, maximum] of [["latitude", -90, 90], ["longitude", -180, 180]] as const) {
        const number = Number(values[field]);
        if (values[field] && (!Number.isFinite(number) || number < minimum || number > maximum)) {
          diagnostic(collector, row, field, "out_of_range", `Value must be between ${minimum} and ${maximum}`);
        }
      }
    } else if (dataset === "links") {
      if (values.from_site_id && values.from_site_id === values.to_site_id) diagnostic(collector, row, "to_site_id", "same_endpoint", "Link endpoints must be different sites");
    } else if (dataset === "measurements") {
      const number = Number(values.value);
      if (values.value && !Number.isFinite(number)) diagnostic(collector, row, "value", "invalid_number", "Measurement value must be finite");
      if (values.measured_at && Number.isNaN(Date.parse(values.measured_at))) diagnostic(collector, row, "measured_at", "invalid_timestamp", "Timestamp must be a valid ISO-compatible date");
    }
    if (collector.total === errorsBefore) validRows += 1;
  }
  return {
    dataset,
    totalRows: rows.length,
    validRows,
    invalidRows: rows.length - validRows,
    totalDiagnostics: collector.total,
    diagnostics: collector.diagnostics,
    diagnosticsTruncated: collector.truncated,
  };
}

function isDataset(value: string | undefined): value is Dataset {
  return value === "circuits" || value === "sites" || value === "links" || value === "measurements";
}

export function createTelecomServer() {
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (request.method === "GET" && url.pathname === "/health") {
        return sendJson(response, 200, { status: "ok", service: "eco-telecom-import-validator" });
      }
      if (request.method === "GET" && url.pathname === "/") {
        return sendJson(response, 200, { service: "eco-telecom-import-validator", datasets: Object.keys(REQUIRED_HEADERS), endpoint: "POST /api/imports/{dataset}" });
      }
      const parts = url.pathname.split("/");
      if (request.method !== "POST" || parts.length !== 4 || parts[1] !== "api" || parts[2] !== "imports" || !isDataset(parts[3])) {
        return sendJson(response, 404, { error: "not found" });
      }
      const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "text/csv") throw new ApiError(415, "content-type must be text/csv");
      const result = validateRows(parts[3], parseCsv(await readCsv(request)));
      return sendJson(response, 200, result);
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 500;
      sendJson(response, status, { error: error instanceof Error ? error.message : "internal server error" });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 4173);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("PORT must be an integer from 0 to 65535");
  const server = createTelecomServer();
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    console.log(`eco-telecom-import-validator listening on http://127.0.0.1:${actualPort}`);
  });
}
