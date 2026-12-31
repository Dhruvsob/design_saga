// Standalone visual QA & privacy verification script for the FF&E module.
// Runs outside frontend/e2e/ so the regular Quality Gate suite is untouched.
// Refuses to run against non-local origins.
import { chromium, request } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const baseURL = process.env.E2E_BASE_URL || "http://127.0.0.1:5173";
const outDir = path.resolve(process.env.OUT_DIR || path.join(process.cwd(), "..", "ffe-visual-artifacts"));
const host = new URL(baseURL).hostname;
if (!["127.0.0.1", "localhost"].includes(host)) {
  throw new Error(`Refusing non-local E2E_BASE_URL: ${baseURL}`);
}

const ownerEmail = process.env.QA_SUPERADMIN_EMAIL || "";
const password = process.env.QA_PASSWORD || "";
const pin = process.env.QA_PIN || "";
if (!ownerEmail || !password || !/^\d{6}$/.test(pin)) {
  throw new Error("QA_SUPERADMIN_EMAIL, QA_PASSWORD, and 6-digit QA_PIN are required");
}

fs.mkdirSync(outDir, { recursive: true });

// ---------------------------------------------------------------------------
// Tiny pure-Node PNG generator (no external deps) for realistic product photo
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const t = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function makeKingBedSwatchPng() {
  const w = 320;
  const h = 240;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  const setPx = (x, y, r, g, b) => {
    const off = y * (w * 3 + 1) + 1 + x * 3;
    raw[off] = r;
    raw[off + 1] = g;
    raw[off + 2] = b;
  };
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0; // filter byte
    for (let x = 0; x < w; x++) {
      // Soft plaster wall backdrop
      const grad = Math.floor((y / h) * 14);
      let r = 242 - grad;
      let g = 236 - grad;
      let b = 226 - grad;
      // Subtle floor plane
      if (y >= 178) { r = 205; g = 191; b = 171; }
      // Wall molding accent
      if (y === 44 || y === 45) { r = 216; g = 207; b = 192; }
      // Walnut slatted headboard (architectural elevation style)
      if (x >= 46 && x <= 274 && y >= 58 && y <= 132) {
        const isGap = (x - 46) % 14 === 0 || (x - 46) % 14 === 1;
        r = isGap ? 92 : 138;
        g = isGap ? 64 : 99;
        b = isGap ? 43 : 68;
      }
      // Upholstered oatmeal headboard cushion
      if (x >= 68 && x <= 252 && y >= 82 && y <= 136) {
        const weave = ((x + y) % 4 === 0) ? -4 : 0;
        r = 215 + weave; g = 203 + weave; b = 185 + weave;
        if (x === 160) { r -= 18; g -= 18; b -= 18; }
      }
      // Pillows
      const inLeftPillow = x >= 80 && x <= 152 && y >= 112 && y <= 138;
      const inRightPillow = x >= 168 && x <= 240 && y >= 112 && y <= 138;
      if (inLeftPillow || inRightPillow) { r = 244; g = 240; b = 232; }
      // Brass side lamps
      if ((x >= 26 && x <= 38) || (x >= 282 && x <= 294)) {
        if (y >= 106 && y <= 128) { r = 235; g = 210; b = 160; }
        if (y >= 129 && y <= 146 && ((x >= 31 && x <= 33) || (x >= 287 && x <= 289))) { r = 176; g = 140; b = 78; }
      }
      // Side tables
      if ((x >= 18 && x <= 44) || (x >= 276 && x <= 302)) {
        if (y >= 146 && y <= 182) { r = 122; g = 88; b = 60; }
      }
      // Bed mattress & linen duvet
      if (x >= 58 && x <= 262 && y >= 134 && y <= 174) {
        if (y < 146) { r = 246; g = 244; b = 239; }
        else {
          const fold = y >= 158 ? -12 : 0;
          r = 164 + fold; g = 148 + fold; b = 127 + fold; // sage-taupe throw
        }
      }
      // Timber bed plinth base & legs
      if (x >= 54 && x <= 266 && y >= 174 && y <= 190) { r = 114; g = 80; b = 52; }
      if (((x >= 60 && x <= 70) || (x >= 250 && x <= 260)) && y >= 190 && y <= 200) { r = 82; g = 57; b = 36; }
      // Small brass border accent at bottom
      if (y >= 224) { r = 165; g = 132; b = 78; }
      setPx(x, y, r, g, b);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------
async function login(identifier, pwd) {
  const ctx = await request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  const res = await ctx.post("/api/auth/login-password", { data: { identifier, password: pwd } });
  if (!res.ok()) throw new Error(`login failed for ${identifier}: ${res.status()} ${await res.text()}`);
  return ctx;
}

async function ensurePin(ctx) {
  const status = await (await ctx.get("/api/auth/pin/status")).json();
  let res = null;
  if (status.setup_required) {
    res = await ctx.post("/api/auth/pin/setup", { data: { pin } });
  } else if (status.locked) {
    res = await ctx.post("/api/auth/pin/unlock", { data: { pin } });
  }
  if (res && !res.ok()) throw new Error(`PIN setup/unlock failed: ${res.status()} ${await res.text()}`);
}

async function apiJson(promise, expected = 200) {
  const res = await promise;
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch { /* non-JSON */ }
  if (res.status() !== expected) {
    throw new Error(`Expected HTTP ${expected}, got ${res.status()}: ${text.slice(0, 400)}`);
  }
  return body;
}

const report = {
  generated_at: new Date().toISOString(),
  base_url: baseURL,
  db_engine_label: process.env.DB_ENGINE_LABEL || "unknown",
  checks: [],
  screenshots: [],
  pdfs: [],
  url_extraction: {},
  privacy_audit: {},
  page_errors: [],
  console_errors: [],
};

function recordCheck(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  const tag = ok ? "PASS" : "FAIL";
  console.log(`[${tag}] ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) throw new Error(`Check failed: ${name} (${detail})`);
}

async function saveShot(page, filename, opts = {}) {
  const fullPath = path.join(outDir, filename);
  await page.screenshot({ path: fullPath, ...opts });
  const stat = fs.statSync(fullPath);
  report.screenshots.push({ file: filename, bytes: stat.size });
  console.log(`[SHOT] ${filename} (${stat.size} bytes)`);
}

async function savePdf(ctx, urlPath, filename) {
  const res = await ctx.get(urlPath);
  if (!res.ok()) throw new Error(`PDF download failed (${urlPath}): HTTP ${res.status()} ${await res.text()}`);
  const buf = await res.body();
  const magic = buf.subarray(0, 4).toString("ascii");
  if (magic !== "%PDF") throw new Error(`${filename} did not return %PDF (got ${JSON.stringify(magic)})`);
  const fullPath = path.join(outDir, filename);
  fs.writeFileSync(fullPath, buf);
  report.pdfs.push({ file: filename, bytes: buf.length, url: urlPath.replace(/\/portal\/[^/]+/, "/portal/<token>") });
  console.log(`[PDF] ${filename} (${buf.length} bytes)`);
  return buf.length;
}

async function main() {
  const imgPath = path.join(outDir, "_tmp_king_bed_swatch.png");
  fs.writeFileSync(imgPath, makeKingBedSwatchPng());

  const stamp = Date.now().toString(36);
  const adminEmail = `ffe-admin-${stamp}@qa.example.com`;
  let browser;
  let adminCtx;
  let anonCtx;
  let keepTimer;

  try {
    // 1. Bootstrap isolated QA tenant & admin
    const sa = await login(ownerEmail, password);
    await ensurePin(sa);
    const org = await apiJson(sa.post("/api/platform/orgs", {
      data: {
        name: `Design Saga Visual QA ${stamp}`,
        admin_email: adminEmail,
        admin_name: "Yash Soni (QA)",
        business_mode: "hybrid",
      },
    }));
    const tokenInvite = String(org.invite_path || "").replace(/^\/invite\//, "");
    const inviteCtx = await request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
    await apiJson(inviteCtx.post("/api/auth/invite/accept", { data: { token: tokenInvite, password } }));
    await inviteCtx.dispose();
    await sa.dispose();

    adminCtx = await login(adminEmail, password);
    await ensurePin(adminCtx);
    const storageState = await adminCtx.storageState();

    keepTimer = setInterval(() => {
      adminCtx.post("/api/auth/pin/touch").catch(() => {});
    }, 60_000);

    // 2. Seed realistic demo project, client, vendor & pre-existing task
    const client = await apiJson(adminCtx.post("/api/clients", {
      data: { name: "KPR Demo", email: "kpr.demo@qa.example.com", phone: "9825011122", client_type: "Residential" },
    }));
    const vendor = await apiJson(adminCtx.post("/api/vendors", {
      data: {
        name: "Vittazio Modular",
        company: "Vittazio Interiors Pvt Ltd",
        agency_type: "vendor",
        contact_person: "Rohan Mehta",
        phone: "9825099887",
        city: "Ahmedabad",
      },
    }));
    const project = await apiJson(adminCtx.post("/api/projects", {
      data: {
        name: "D_1101, Oeuvre 2 — Visual QA",
        client_id: client.id,
        project_type: "Residential",
        engagement_type: "turnkey",
        stage: "Execution",
        site_address: "Bodakdev, Ahmedabad",
        site_area_sqft: 2450,
        description: "4BHK luxury residence — isolated FF&E Schedule & Project Roadmap visual verification.",
      },
    }));
    const existingTask = await apiJson(adminCtx.post("/api/tasks", {
      data: {
        title: "Find Agency for Mandir",
        project_id: project.id,
        task_type: "vendor",
        area: "Pooja Room",
        category: "Marble",
        status: "in_progress",
        status_detail: "In Progress",
        priority: "high",
        remarks: "Shortlist Makrana marble carving agency",
      },
    }));
    recordCheck("seed_demo_entities", true, `project=${project.id}, vendor=${vendor.id}, existing_task=${existingTask.id}`);

    // 3. Open browser as QA Admin at 1440x900
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (e) => report.page_errors.push(String(e).slice(0, 400)));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const txt = msg.text();
        // Ignore expected SSRF/404 probes if any hit the page
        if (!txt.includes("favicon")) report.console_errors.push(txt.slice(0, 300));
      }
    });

    await page.goto(`${baseURL}/projects/${project.id}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("tab-group-work").waitFor({ state: "visible" });
    await page.getByTestId("tab-group-work").click();
    await page.getByTestId("tab-FF&E Schedule").waitFor({ state: "visible" });
    await page.getByTestId("tab-Tasks").waitFor({ state: "visible" });
    await page.getByTestId("tab-FF&E Schedule").click();
    await page.getByTestId("project-ffe").waitFor({ state: "visible" });
    recordCheck("ffe_tab_beside_tasks", true, "Projects → Work → FF&E Schedule rendered beside Tasks");

    // 4. Create Areas & Sub-Area via UI (starts from empty state "+ Add Custom Area")
    await page.getByRole("button", { name: "+ Add Custom Area" }).click();
    let areaModal = page.getByTestId("ffe-area-modal");
    await areaModal.waitFor({ state: "visible" });
    await areaModal.getByPlaceholder(/Master Bedroom/i).fill("Master Bedroom");
    await areaModal.getByPlaceholder("e.g. MB").fill("MB");
    await areaModal.getByPlaceholder("e.g. 320").fill("320");
    await areaModal.getByRole("button", { name: "Save Area" }).click();
    await areaModal.waitFor({ state: "hidden" });
    await page.getByTestId("ffe-area-MB").waitFor({ state: "visible" });

    // Create Sub-Area "Master Bathroom" via UI and capture Area/Sub-Area modal screenshot
    await page.getByTestId("ffe-add-area-btn").click();
    areaModal = page.getByTestId("ffe-area-modal");
    await areaModal.waitFor({ state: "visible" });
    await areaModal.getByPlaceholder(/Master Bedroom/i).fill("Master Bathroom");
    await areaModal.getByPlaceholder("e.g. MB").fill("MBT");
    await areaModal.getByPlaceholder("e.g. 320").fill("90");
    await areaModal.locator("select").selectOption({ label: "MB — Master Bedroom" });
    await page.waitForTimeout(300);
    await saveShot(page, "02-area-subarea-management.png");
    await areaModal.getByRole("button", { name: "Save Area" }).click();
    await areaModal.waitFor({ state: "hidden" });
    await page.getByText("Master Bathroom").first().waitFor({ state: "visible" });

    // Add Kitchen & Pooja Room via API (already verified UI modal create)
    const kitchen = await apiJson(adminCtx.post(`/api/projects/${project.id}/ffe/areas`, {
      data: { name: "Kitchen", code: "KW", area_sqft: 180 },
    }));
    const pooja = await apiJson(adminCtx.post(`/api/projects/${project.id}/ffe/areas`, {
      data: { name: "Pooja Room", code: "PR", area_sqft: 65 },
    }));

    // 5. Add King Bed via UI modal + upload real generated PNG + inline custom category check
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("tab-group-work").click();
    await page.getByTestId("tab-FF&E Schedule").click();
    await page.getByTestId("ffe-area-MB").waitFor({ state: "visible" });
    await saveShot(page, "02b-area-subarea-summary.png");

    await page.getByTestId("ffe-add-item-btn").click();
    const itemModal = page.getByTestId("ffe-item-modal");
    await itemModal.waitFor({ state: "visible" });
    await itemModal.getByPlaceholder(/King Bed/i).fill("King Bed");
    await itemModal.getByRole("button", { name: "+ New category" }).click();
    await itemModal.getByPlaceholder("Custom category...").fill("Pooja Inlay");
    await itemModal.getByRole("button", { name: "Add", exact: true }).click();
    // Confirm custom category immediately appears in dropdown and select Furniture for King Bed
    const catSelect = itemModal.locator('select:has(option:text-is("Pooja Inlay"))');
    await catSelect.waitFor({ state: "visible" });
    const catOpts = await catSelect.locator("option").allTextContents();
    recordCheck("custom_category_immediate_dropdown", catOpts.includes("Pooja Inlay"), `options_count=${catOpts.length}`);
    await catSelect.selectOption({ label: "Furniture" });
    await itemModal.getByPlaceholder(/Short specification/i).fill("Platform king bed with fluted walnut headboard and concealed hydraulic storage.");
    await itemModal.locator('label:has-text("Brand") input').fill("Custom Studio");
    await itemModal.locator('label:has-text("Material / Finish") input').fill("Teak Veneer & Linen");
    await itemModal.locator("label").filter({ hasText: /^L$/ }).locator("input").fill("72");
    await itemModal.locator("label").filter({ hasText: /^W$/ }).locator("input").fill("78");
    await itemModal.locator("label").filter({ hasText: /^H$/ }).locator("input").fill("42");
    await itemModal.locator('label:has-text("Agency / Vendor") select').selectOption({ label: "Vittazio Modular" });
    await itemModal.locator('label:has-text("Lead Time") input').fill("6-8 wks");
    await itemModal.locator('label:has-text("Remarks / Site Notes") input').fill("Match headboard fabric to curtain swatch");
    await itemModal.locator('input[type="file"]').setInputFiles(imgPath);
    const [createItemRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/projects/${project.id}/ffe/items`) && r.request().method() === "POST"),
      itemModal.getByRole("button", { name: "Add to Schedule" }).click(),
    ]);
    if (!createItemRes.ok()) {
      throw new Error(`UI create item failed: HTTP ${createItemRes.status()} ${await createItemRes.text()}`);
    }
    const createdKingBed = await createItemRes.json();
    await itemModal.waitFor({ state: "hidden", timeout: 20_000 });
    await page.getByTestId(`ffe-row-${createdKingBed.code}`).waitFor({ state: "visible" });
    recordCheck("ui_create_item_with_image", true, `King Bed (${createdKingBed.code}) added via UI modal with uploaded PNG`);

    // Fetch created IDs and enrich King Bed + seed hierarchy & hidden Kitchen item
    let roadmap = await apiJson(adminCtx.get(`/api/projects/${project.id}/ffe`));
    const kingBed = roadmap.items.find((i) => i.id === createdKingBed.id || i.title === "King Bed");
    recordCheck("king_bed_fetched", Boolean(kingBed), `id=${kingBed?.id}, code=${kingBed?.code}`);
    const mbArea = roadmap.areas.find((a) => a.name === "Master Bedroom");
    const mbtArea = roadmap.areas.find((a) => a.name === "Master Bathroom");
    const poojaInlayCat = roadmap.categories.find((c) => c.name === "Pooja Inlay");
    recordCheck("king_bed_image_uploaded", (kingBed.media || []).length >= 1, `media=${(kingBed.media || []).length}`);

    await apiJson(adminCtx.patch(`/api/ffe/items/${kingBed.id}`, {
      data: {
        color: "Warm Walnut / Oatmeal",
        finish: "Matte PU",
        drawing_ref: "ID-MB-02",
        product_url: "https://example.com/king-bed-demo",
        trade_cost: 50000,
        retail_cost: 75000,
        gst_pct: 18,
        remarks: "Match headboard fabric to curtain swatch",
        internal_notes: "SECRET_MARGIN_DO_NOT_LEAK_38%",
        is_client_visible: true,
        parties: [
          { vendor_id: vendor.id, name: vendor.name, role: "vendor" },
          { vendor_id: null, name: "Ramubhai", role: "agency" },
        ],
      },
    }));

    // Sub-item 1 via UI "+ Sub" button on King Bed row
    await page.getByTestId(`ffe-row-${kingBed.code}`).getByRole("button", { name: "Sub" }).click();
    const subModal = page.getByTestId("ffe-item-modal");
    await subModal.waitFor({ state: "visible" });
    await subModal.getByPlaceholder(/King Bed/i).fill("Bed Body & Storage");
    await subModal.locator('select:has(option[value="site_work"])').selectOption("site_work");
    await subModal.locator('select:has(option[value="Selection Req."])').selectOption("In Progress");
    await subModal.locator('label:has-text("Material / Finish") input').fill("Marine Ply + Teak Veneer");
    await subModal.getByPlaceholder("Agency or vendor name").fill("Ramubhai");
    const [createSubRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/projects/${project.id}/ffe/items`) && r.request().method() === "POST"),
      subModal.getByRole("button", { name: "Add to Schedule" }).click(),
    ]);
    if (!createSubRes.ok()) {
      throw new Error(`UI create sub-item failed: HTTP ${createSubRes.status()} ${await createSubRes.text()}`);
    }
    await subModal.waitFor({ state: "hidden", timeout: 20_000 });
    await page.getByText("Bed Body & Storage").first().waitFor({ state: "visible" });

    // Remaining hierarchy items via API
    await apiJson(adminCtx.post(`/api/projects/${project.id}/ffe/items`, {
      data: {
        area_id: mbArea.id,
        parent_item_id: kingBed.id,
        item_type: "swatch",
        title: "Headboard Upholstery",
        description: "Oatmeal linen boucle fabric sample for approval",
        category_name: "Soft Furnishing",
        quantity: 6,
        unit: "Mtr",
        brand: "Warwick Fabrics",
        color: "Oatmeal",
        material: "Linen Boucle",
        status: "Selection Req.",
        remarks: "Client to sign off swatch A or B",
        is_client_visible: true,
      },
    }));
    await apiJson(adminCtx.post(`/api/projects/${project.id}/ffe/items`, {
      data: {
        area_id: mbArea.id,
        parent_item_id: kingBed.id,
        item_type: "product",
        title: "Mattress",
        description: "Orthopedic pocket spring king mattress",
        category_name: "Furniture",
        quantity: 1,
        unit: "Nos",
        brand: "Sleepwell",
        dim_length: "72",
        dim_width: "78",
        dim_height: "8",
        dim_unit: "in",
        lead_time: "2 wks",
        status: "To Order",
        is_client_visible: true,
      },
    }));
    await apiJson(adminCtx.post(`/api/projects/${project.id}/ffe/items`, {
      data: {
        area_id: mbtArea.id,
        item_type: "product",
        title: "Vanity Counter & Mirror",
        description: "Fluted stone vanity with backlit brass mirror",
        category_name: "Stone Work",
        quantity: 1,
        unit: "Set",
        material: "Italian Marble",
        status: "Pending",
        is_client_visible: true,
      },
    }));
    // Client-HIDDEN item for leak verification
    await apiJson(adminCtx.post(`/api/projects/${project.id}/ffe/items`, {
      data: {
        area_id: kitchen.id,
        item_type: "site_work",
        title: "Island Stone Work",
        description: "Internal stone base fabrication & structural bracing",
        category_name: "Stone Work",
        quantity: 1,
        unit: "Lot",
        trade_cost: 85000,
        retail_cost: 120000,
        internal_notes: "SECRET_INTERNAL_KITCHEN_COST_85000",
        status: "In Progress",
        is_client_visible: false,
      },
    }));
    const mandir = await apiJson(adminCtx.post(`/api/projects/${project.id}/ffe/items`, {
      data: {
        area_id: pooja.id,
        item_type: "product",
        title: "Custom Mandir Unit",
        description: "Carved Makrana marble temple with brass inlay jaali",
        category_id: poojaInlayCat?.id || null,
        category_name: "Pooja Inlay",
        quantity: 1,
        unit: "Set",
        material: "Makrana Marble",
        status: "Selection Req.",
        is_client_visible: true,
      },
    }));

    // 6. Reload FF&E Tracker & verify rendered thumbnails + capture screenshots 01 and 03
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("tab-group-work").click();
    await page.getByTestId("tab-FF&E Schedule").click();
    await page.getByTestId(`ffe-row-${kingBed.code}`).waitFor({ state: "visible" });
    await page.waitForTimeout(800); // wait for AuthImage blob fetch

    const trackerImg = page.getByTestId(`ffe-row-${kingBed.code}`).locator("img").first();
    await trackerImg.waitFor({ state: "visible", timeout: 10_000 });
    const thumbOk = await trackerImg.evaluate((img) => img.complete && img.naturalWidth > 0);
    recordCheck("tracker_thumbnail_renders", thumbOk, "King Bed AuthImage loaded with naturalWidth > 0");

    await saveShot(page, "01-projects-work-ffe-tab.png");
    await page.getByTestId(`ffe-area-${mbArea.code}`).scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await saveShot(page, "03-item-hierarchy.png");

    // 7. Open King Bed Drawer, capture 04 & 05
    await page.getByTestId(`ffe-row-${kingBed.code}`).getByRole("button", { name: "Details" }).click();
    const drawer = page.getByTestId("ffe-item-drawer");
    await drawer.waitFor({ state: "visible" });
    await page.waitForTimeout(600);
    await saveShot(page, "04-item-edit-drawer.png");

    const assignmentsSection = drawer.getByText("ASSIGNMENTS (TEAM, AGENCIES & VENDORS)");
    await assignmentsSection.scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await saveShot(page, "05-assignments-and-vendors.png");

    // 8. Task integration: Create task from King Bed + duplicate 409 check + sync status to In Progress
    const linkedSection = drawer.getByText("LINKED ERP TASK");
    await linkedSection.scrollIntoViewIfNeeded();
    await drawer.getByRole("button", { name: "Create Task From This Item" }).click();
    await drawer.getByRole("button", { name: "Unlink" }).waitFor({ state: "visible" });

    // Confirm duplicate create-task guard returns 409
    const dupRes = await adminCtx.post(`/api/ffe/items/${kingBed.id}/create-task`, { data: { task_type: "vendor" } });
    recordCheck("duplicate_create_task_409", dupRes.status() === 409, `HTTP ${dupRes.status()}`);

    // Change King Bed status to "In Progress" inside drawer with sync checked, screenshot, and save
    await drawer.locator('select:has(option[value="Selection Req."])').selectOption("In Progress");
    await linkedSection.scrollIntoViewIfNeeded();
    await saveShot(page, "06-task-integration.png");
    const [patchKingBedRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/ffe/items/${kingBed.id}`) && r.request().method() === "PATCH"),
      drawer.getByRole("button", { name: "Save Changes" }).click(),
    ]);
    if (!patchKingBedRes.ok()) {
      throw new Error(`Drawer save failed: HTTP ${patchKingBedRes.status()} ${await patchKingBedRes.text()}`);
    }
    await drawer.waitFor({ state: "hidden" });

    // Link pre-existing task "Find Agency for Mandir" to Custom Mandir Unit
    await apiJson(adminCtx.post(`/api/ffe/items/${mandir.id}/link-task`, { data: { task_id: existingTask.id } }));

    // Verify backend task synchronization & timeline entry
    roadmap = await apiJson(adminCtx.get(`/api/projects/${project.id}/ffe`));
    const updatedKingBed = roadmap.items.find((i) => i.id === kingBed.id);
    recordCheck(
      "task_status_synced",
      updatedKingBed?.linked_task?.status === "in_progress",
      `linked_task_status=${updatedKingBed?.linked_task?.status}`
    );
    const taskDetail = await apiJson(adminCtx.get(`/api/tasks/${updatedKingBed.linked_task_id}`));
    const hasSyncEvent = (taskDetail.timeline || []).some((e) => String(e.details || "").includes("FF&E"));
    recordCheck("task_timeline_sync_event", hasSyncEvent, `events=${(taskDetail.timeline || []).length}`);

    // Capture Projects → Work → Tasks WITHOUT reload to verify live refresh after FF&E task creation
    await page.getByTestId("tab-Tasks").click();
    await page.getByText("King Bed").first().waitFor({ state: "visible", timeout: 10_000 });
    await page.getByText("Find Agency for Mandir").waitFor({ state: "visible" });
    await saveShot(page, "06b-tasks-tab-synced.png");

    // 9. Schedule Preview & Export screenshots (Internal Master + Client Presentation)
    await page.getByTestId("tab-FF&E Schedule").click();
    await page.getByTestId("ffe-mode-preview").click();
    const preview = page.getByTestId("ffe-preview");
    await preview.waitFor({ state: "visible" });
    await preview.getByRole("button", { name: "Internal Master" }).click();
    await preview.locator('label:has-text("Pricing / Cost") input').check();
    await page.waitForTimeout(500);
    await saveShot(page, "07-schedule-preview.png", { fullPage: true });

    await preview.getByRole("button", { name: "Client Presentation" }).click();
    await preview.locator('label:has-text("Agency / Vendor") input').uncheck();
    await page.waitForTimeout(300);
    const previewTxt = await preview.innerText();
    recordCheck(
      "preview_zone_numbering_starts_01",
      previewTxt.includes("ZONE 01") && !previewTxt.includes("ZONE 00") && !previewTxt.includes("Kitchen"),
      "Preview starts at ZONE 01 and omits empty client-hidden Kitchen zone"
    );
    await saveShot(page, "07b-schedule-preview-client.png", { fullPage: true });

    // 10. Export all 4 PDFs (internal, site, client, portal-client)
    await apiJson(adminCtx.patch(`/api/projects/${project.id}/ffe/settings`, {
      data: {
        revision_code: "Rev A",
        client_portal_enabled: true,
        client_show_cost: true,
        client_show_vendor: false,
        client_show_remarks: true,
        client_show_dimensions: true,
      },
    }));
    await savePdf(adminCtx, `/api/projects/${project.id}/ffe/pdf?mode=internal&show_cost=true&show_vendor=true&show_remarks=true`, "ffe-schedule-internal.pdf");
    await savePdf(adminCtx, `/api/projects/${project.id}/ffe/pdf?mode=site`, "ffe-schedule-site.pdf");
    await savePdf(adminCtx, `/api/projects/${project.id}/ffe/pdf?mode=client&show_cost=true&show_vendor=false&show_remarks=true`, "ffe-schedule-client.pdf");
    const shareToken = roadmap.project.share_token;
    const anonReq = await request.newContext({ baseURL });
    await savePdf(anonReq, `/api/portal/${shareToken}/ffe/pdf`, "ffe-schedule-portal-client.pdf");

    // 11. Product URL extraction & SSRF guard verification
    const ssrfLocal = await adminCtx.post("/api/ffe/extract-url", { data: { url: "http://127.0.0.1:8001/api/auth/me" } });
    const ssrfMeta = await adminCtx.post("/api/ffe/extract-url", { data: { url: "http://169.254.169.254/latest/meta-data/" } });
    recordCheck("ssrf_localhost_blocked", ssrfLocal.status() === 400, `HTTP ${ssrfLocal.status()}`);
    recordCheck("ssrf_metadata_blocked", ssrfMeta.status() === 400, `HTTP ${ssrfMeta.status()}`);

    const pubRes = await adminCtx.post("/api/ffe/extract-url", { data: { url: "https://example.com" } });
    const pubJson = await pubRes.json().catch(() => ({}));
    report.url_extraction = {
      ssrf_localhost_status: ssrfLocal.status(),
      ssrf_metadata_status: ssrfMeta.status(),
      public_url: "https://example.com",
      public_http_status: pubRes.status(),
      public_result: pubJson,
    };
    console.log(`[INFO] Public URL extraction result: HTTP ${pubRes.status()} ${JSON.stringify(pubJson)}`);

    // 12. Client Portal privacy audit + screenshots (unauthenticated incognito context!)
    anonCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const pPage = await anonCtx.newPage();
    pPage.setDefaultTimeout(20_000);
    pPage.on("pageerror", (e) => report.page_errors.push(`portal: ${String(e).slice(0, 300)}`));

    const hasLeak = (haystack, term) =>
      /^\d[\d,]*$/.test(term)
        ? new RegExp(`(?<!\\d)${term.replace(/,/g, ",")}(?!\\d)`).test(haystack)
        : haystack.includes(term);

    // Variant A: client_show_cost=true, client_show_vendor=false
    const portalJsonA = await apiJson(anonReq.get(`/api/portal/${shareToken}`));
    const ffeStrA = JSON.stringify(portalJsonA.ffe || {});
    const forbiddenJsonA = [
      "trade_cost", "extended_trade_cost", "total_trade_cost", "internal_notes",
      "SECRET_MARGIN_DO_NOT_LEAK_38%", "SECRET_INTERNAL_KITCHEN_COST_85000",
      "Vittazio Modular", "Ramubhai", "Island Stone Work", "50000", "50,000", "85000", "120000",
    ];
    const leaksJsonA = forbiddenJsonA.filter((s) => hasLeak(ffeStrA, s));
    const leakSnippetsA = leaksJsonA.map((s) => {
      const m = new RegExp(`.{0,30}${s.replace(/,/g, ",")}.{0,30}`).exec(ffeStrA);
      return `${s} (${m ? m[0] : "?"})`;
    });
    report.privacy_audit.portal_json_cost_no_vendor = { leaks: leaksJsonA, checked_terms: forbiddenJsonA };
    recordCheck("portal_json_no_leaks_cost_no_vendor", leaksJsonA.length === 0, leaksJsonA.length ? `LEAKS: ${leakSnippetsA.join(" | ")}` : "0 leaks");

    await pPage.goto(`${baseURL}/portal/${shareToken}`, { waitUntil: "domcontentloaded" });
    await pPage.getByTestId("portal-ffe").waitFor({ state: "visible" });
    await pPage.waitForTimeout(800);
    const portalImg = pPage.getByTestId("portal-ffe").locator("img").first();
    await portalImg.waitFor({ state: "visible", timeout: 10_000 });
    const portalThumbOk = await portalImg.evaluate((img) => img.complete && img.naturalWidth > 0);
    recordCheck("portal_thumbnail_renders", portalThumbOk, "Client Portal public image loaded with naturalWidth > 0");
    const domTextA = await pPage.getByTestId("portal-ffe").innerText();
    const forbiddenDomA = [
      "SECRET_MARGIN_DO_NOT_LEAK_38%", "Vittazio Modular", "Ramubhai",
      "Island Stone Work", "50,000", "50000", "85,000", "1,20,000",
    ];
    const leaksDomA = forbiddenDomA.filter((s) => hasLeak(domTextA, s));
    const requiredDomA = ["King Bed", "Bed Body & Storage", "Headboard Upholstery", "Mattress", "Custom Mandir Unit", "75,000"];
    const missingDomA = requiredDomA.filter((s) => !domTextA.includes(s));
    report.privacy_audit.portal_dom_cost_no_vendor = { leaks: leaksDomA, missing: missingDomA };
    recordCheck("portal_dom_no_leaks_cost_no_vendor", leaksDomA.length === 0 && missingDomA.length === 0, `leaks=${leaksDomA.length}, missing=${missingDomA.join(",")}`);
    await saveShot(pPage, "08-client-portal-cost-no-vendor.png", { fullPage: true });

    // Variant B: client_show_cost=false, client_show_vendor=true
    await apiJson(adminCtx.patch(`/api/projects/${project.id}/ffe/settings`, {
      data: { client_show_cost: false, client_show_vendor: true },
    }));
    const portalJsonB = await apiJson(anonReq.get(`/api/portal/${shareToken}`));
    const ffeStrB = JSON.stringify(portalJsonB.ffe || {});
    const forbiddenJsonB = [
      "trade_cost", "extended_trade_cost", "total_trade_cost",
      "retail_cost", "extended_retail_cost", "total_retail_cost",
      "internal_notes", "SECRET_MARGIN_DO_NOT_LEAK_38%",
      "Island Stone Work", "50000", "75000",
    ];
    const leaksJsonB = forbiddenJsonB.filter((s) => hasLeak(ffeStrB, s));
    report.privacy_audit.portal_json_vendor_no_cost = { leaks: leaksJsonB, checked_terms: forbiddenJsonB };
    recordCheck("portal_json_no_leaks_vendor_no_cost", leaksJsonB.length === 0, leaksJsonB.length ? `LEAKS: ${leaksJsonB.join(", ")}` : "0 leaks");

    await pPage.reload({ waitUntil: "domcontentloaded" });
    await pPage.getByTestId("portal-ffe").waitFor({ state: "visible" });
    await pPage.waitForTimeout(600);
    const domTextB = await pPage.getByTestId("portal-ffe").innerText();
    const forbiddenDomB = ["75,000", "50,000", "SECRET_MARGIN_DO_NOT_LEAK_38%", "Island Stone Work"];
    const leaksDomB = forbiddenDomB.filter((s) => domTextB.includes(s));
    const hasVendorB = domTextB.includes("Vittazio Modular");
    report.privacy_audit.portal_dom_vendor_no_cost = { leaks: leaksDomB, vendor_visible: hasVendorB };
    recordCheck("portal_dom_vendor_no_cost", leaksDomB.length === 0 && hasVendorB, `leaks=${leaksDomB.length}, vendor_visible=${hasVendorB}`);
    await saveShot(pPage, "08b-client-portal-vendor-no-cost.png", { fullPage: true });
    await anonReq.dispose();

    // Restore Variant A settings so saved DB matches exported portal PDF
    await apiJson(adminCtx.patch(`/api/projects/${project.id}/ffe/settings`, {
      data: { client_show_cost: true, client_show_vendor: false },
    }));

    // 13. Company Stamp Studio, Dashboard Studio Operations, FF&E Portfolio & Stamped Invoice PDF
    await apiJson(adminCtx.patch("/api/org/current", {
      data: {
        display_name: "Design Saga",
        gstin: "24AABCU9603R1ZM",
        address: { city: "Ahmedabad", state: "Gujarat", country: "India" },
      },
    }));
    await page.goto(`${baseURL}/settings/company`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("stamp-card").waitFor({ state: "visible" });
    await page.getByTestId("stamp-generate-btn").click();
    await page.getByTestId("stamp-preview").waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(400);
    await page.getByTestId("stamp-card").scrollIntoViewIfNeeded();
    await saveShot(page, "09-company-settings-stamp.png", { fullPage: true });
    recordCheck("company_stamp_generated", true, "Official Design Saga stamp generated & previewed");

    // Dashboard Studio Operations pulse
    await page.goto(`${baseURL}/dashboard`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("studio-operations").waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(400);
    await saveShot(page, "10-dashboard-studio-pulse.png", { fullPage: true });
    recordCheck("dashboard_studio_pulse_rendered", true, "Studio Operations & Quick Shortcuts rendered");

    // Portfolio FF&E Schedules page (/ffe)
    await page.goto(`${baseURL}/ffe`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("ffe-portfolio-page").waitFor({ state: "visible", timeout: 15_000 });
    await page.getByText("D_1101, Oeuvre 2 — Visual QA").waitFor({ state: "visible" });
    await saveShot(page, "11-ffe-portfolio-page.png", { fullPage: true });
    recordCheck("ffe_portfolio_page_rendered", true, "Portfolio /ffe page lists active project roadmap");

    // Create sample invoice & export PDF to verify stamp embedding
    const sampleInv = await apiJson(adminCtx.post("/api/invoices", {
      data: {
        client_id: client.id,
        project_id: project.id,
        due_date: "2027-01-15",
        tax_rate: 18,
        status: "sent",
        doc_type: "invoice",
        items: [{ description: "Architectural & FF&E Design Consultancy Fee", quantity: 1, rate: 150000, amount: 150000 }],
      },
    }));
    await savePdf(adminCtx, `/api/invoices/${sampleInv.id}/pdf`, "invoice-with-stamp.pdf");
    recordCheck("stamped_invoice_pdf_exported", true, `invoice=${sampleInv.number || sampleInv.id}`);

    recordCheck("no_uncaught_page_errors", report.page_errors.length === 0, `page_errors=${report.page_errors.length}`);
  } finally {
    if (keepTimer) clearInterval(keepTimer);
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
    fs.writeFileSync(path.join(outDir, "verification-report.json"), JSON.stringify(report, null, 2));
    await anonCtx?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await adminCtx?.dispose().catch(() => {});
  }
}

main().catch((err) => {
  console.error("Visual QA failed:", err);
  process.exit(1);
});
