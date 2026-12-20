import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
const APPROVED = "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev";
if (BASE !== APPROVED) throw new Error("Refusing to run against anything except the approved staging Worker.");

const email = "sba-workbench-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const projectName = "Staging Workbench Autopilot " + randomBytes(4).toString("hex");
const fasta = ">taxon_alpha\nACGTACGTACGTACGTACGTACGTACGTACGT\n>taxon_beta\nACGTACGTTCGTACGTACGTACGTACGTACGT\n>taxon_gamma\nACGTACGTACGTTCGTACGTACGTACGTACGT\n";
const fileBytes = Buffer.from(fasta, "utf8");
const expectedSha = createHash("sha256").update(fileBytes).digest("hex");
const microbiomeFiles = {
  reads: { name: "project-reads.fastq", mimeType: "text/plain", content: "@read1\nACGTACGT\n+\nIIIIIIII\n" },
  barcodes: { name: "project-barcodes.fastq", mimeType: "text/plain", content: "@barcode1\nACGT\n+\nIIII\n" },
  metadata: { name: "project-sample-metadata.tsv", mimeType: "text/tab-separated-values", content: "sample-id\tbarcode-sequence\tbody-site\nsample-1\tACGT\tgut\n" }
};
const microbiomeBuffers = Object.fromEntries(Object.entries(microbiomeFiles).map(([role, item]) => [role, Buffer.from(item.content, "utf8")]));
const microbiomeHashes = Object.fromEntries(Object.entries(microbiomeBuffers).map(([role, buffer]) => [role, createHash("sha256").update(buffer).digest("hex")]));

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const datasetPosts = [];
const prohibitedSubmissions = [];
const rawSequencePosts = [];
const pageErrors = [];
const microbiomeWorkflowSubmissions = [];
const aiWorkspacePlanPosts = [];
const orchestrationRequests = [];
const orchestrationRequestFailures = [];
page.on("pageerror", (error) => pageErrors.push(error.message));
page.on("requestfailed", (request) => {
  let pathname = "";
  try { pathname = new URL(request.url()).pathname; } catch { return; }
  if (request.method() === "POST" && pathname === "/api/assistant/orchestration/reason") {
    orchestrationRequestFailures.push({ path: pathname, error: request.failure() ?? null });
  }
});
page.on("request", (request) => {
  if (request.method() !== "POST") return;
  let pathname = "";
  try { pathname = new URL(request.url()).pathname; } catch { return; }
  const postBody = request.postData() || "";
  if (pathname === "/api/assistant/orchestration/reason") orchestrationRequests.push({ method: request.method(), path: pathname });
  if (pathname === "/api/ai/requests") aiWorkspacePlanPosts.push(pathname);
  const rawInputs = [fasta, ...Object.values(microbiomeFiles).map((item) => item.content)];
  if (rawInputs.some((value) => postBody.includes(value) || postBody.includes(JSON.stringify(value).slice(1, -1)))) rawSequencePosts.push(pathname);
  if (pathname.startsWith("/api/workspace/projects/") && pathname.endsWith("/datasets")) {
    try { datasetPosts.push(request.postDataJSON()); } catch { datasetPosts.push(null); }
  }
  if (pathname.startsWith("/api/ai/workflows/microbiome/") && ["/consent", "/run", "/advance", "/retry"].some((suffix) => pathname.endsWith(suffix))) microbiomeWorkflowSubmissions.push(pathname);
  if (
    pathname === "/api/providers/jobs"
    || pathname === "/api/providers/galaxy/upload"
    || (pathname.startsWith("/api/ai/workflows/")
      && ["/run", "/resume", "/continue-stages", "/resume-stages"].some((suffix) => pathname.endsWith(suffix)))
  ) prohibitedSubmissions.push(pathname);
});

try {
  // Create one real, temporary server-verified researcher session in staging.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging Workbench Autopilot QA");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  await page.waitForFunction(() => /Signed in as .*server-verified/.test(
    document.getElementById("wb-session-identity")?.textContent || ""
  ), null, { timeout: 30000 });

  const identity = await page.evaluate(async () => {
    const [sessionResponse, identityResponse] = await Promise.all([
      fetch("/api/auth/get-session", { credentials: "same-origin" }),
      fetch("/api/assistant/identity", { credentials: "same-origin" })
    ]);
    const session = await sessionResponse.json();
    const user = await identityResponse.json();
    return {
      session_http: sessionResponse.status,
      session_verified: typeof session?.user?.id === "string",
      identity_http: identityResponse.status,
      authenticated: user?.authenticated === true
    };
  });
  assert.equal(identity.session_http, 200);
  assert.equal(identity.session_verified, true);
  assert.equal(identity.identity_http, 200);
  assert.equal(identity.authenticated, true);

  // Create one owned project. The page must open it rather than asking the
  // researcher to select the only available active project again.
  await page.click("#wb-new-project");
  await page.fill("#wb-project-name", projectName);
  await page.fill("#wb-project-objective", "Assess a tiny nucleotide input and recommend the next suitable analysis.");
  await page.click("#wb-project-create");
  await page.waitForFunction((name) => {
    const project = document.getElementById("wb-project");
    return project && !project.hidden && document.getElementById("wb-view-name")?.textContent === name;
  }, projectName, { timeout: 30000 });

  // Reload without a project query parameter. With exactly one active project,
  // the server-owned roster should restore it automatically.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.waitForFunction((name) => {
    const project = document.getElementById("wb-project");
    return project && !project.hidden && document.getElementById("wb-view-name")?.textContent === name;
  }, projectName, { timeout: 30000 });
  assert.equal(new URL(page.url()).searchParams.has("project"), false,
    "Auto-selection must work without a manually supplied project id.");

  // Select a tiny file. SHA-256, size, filename and format must be calculated
  // in-browser only. No dataset registration or provider upload occurs here.
  await page.click('.wb-tab[data-view="datasets"]');
  await page.locator("#wb-ds-file").setInputFiles({
    name: "autopilot_test.fasta",
    mimeType: "text/plain",
    buffer: fileBytes
  });
  await page.waitForFunction((sha) => document.getElementById("wb-ds-sha256")?.value === sha,
    expectedSha, { timeout: 15000 });
  assert.equal(await page.locator("#wb-ds-filename").inputValue(), "autopilot_test.fasta");
  assert.equal(await page.locator("#wb-ds-size").inputValue(), String(fileBytes.length));
  assert.equal(await page.locator("#wb-ds-format").inputValue(), "fasta");
  assert.equal(await page.locator("#wb-ds-validation").inputValue(), "unvalidated");
  await page.locator("#wb-ds-keep-local").check();
  assert.equal(datasetPosts.length, 0, "Selecting a file must not register metadata automatically.");
  assert.deepEqual(prohibitedSubmissions, [], "Selecting a file must not upload bytes or launch a job.");

  // Registration remains a distinct, deliberate metadata-only submit. Its
  // body may include hashes/labels but must never contain FASTA content.
  const registerResponsePromise = page.waitForResponse((response) => {
    try {
      const pathname = new URL(response.url()).pathname;
      return pathname.startsWith("/api/workspace/projects/")
        && pathname.endsWith("/datasets")
        && response.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 30000 });
  await page.click("#wb-ds-register");
  const registrationResponse = await registerResponsePromise;
  assert.ok([200, 201].includes(registrationResponse.status()),
    "Metadata registration must be accepted by the authenticated owner endpoint.");
  await page.waitForFunction(() => document.querySelectorAll("#wb-datasets-body tr").length > 0, null, { timeout: 30000 });
  assert.equal(datasetPosts.length, 1);
  assert.equal(datasetPosts[0]?.filename, "autopilot_test.fasta");
  assert.equal(datasetPosts[0]?.size_bytes, fileBytes.length);
  assert.equal(datasetPosts[0]?.sha256, expectedSha);
  assert.equal(datasetPosts[0]?.file_format, "fasta");
  assert.equal(JSON.stringify(datasetPosts[0]).includes(fasta), false,
    "Dataset registration must not send file contents, only metadata.");
  const registrationBody = await registrationResponse.json();
  const registeredDataset = registrationBody.dataset;
  assert.match(registeredDataset?.id ?? "", /^ds_[0-9a-f]{16}$/);
  assert.match(registeredDataset?.project_id ?? "", /^proj_[0-9a-f]{16}$/);
  assert.equal(registeredDataset.sha256, expectedSha);
  await page.waitForSelector("#wb-datasets-body a[data-local-dataset-handoff='16s']", { timeout: 15000 });
  const sixteenHref = await page.locator("#wb-datasets-body a[data-local-dataset-handoff='16s']").getAttribute("href");
  const handoffUrl = new URL(sixteenHref, BASE);
  assert.equal(handoffUrl.searchParams.get("project"), registeredDataset.project_id);
  assert.equal(handoffUrl.searchParams.get("dataset"), registeredDataset.id);
  assert.deepEqual(prohibitedSubmissions, [], "Metadata registration must not launch scientific jobs.");

  // Browser-local handoff must prefill 16S without sending sequence bytes or
  // creating a request. The existing consent and submit controls remain untouched.
  await page.goto(sixteenHref.startsWith("http") ? sixteenHref : new URL(sixteenHref, BASE).toString(), { waitUntil: "domcontentloaded" });
  await page.waitForFunction((expected) => document.getElementById("fasta-text")?.value === expected, fasta, { timeout: 20000 });
  assert.equal(await page.locator("#create-request").isEnabled(), true);
  assert.match(await page.locator("#project-context").textContent(), /loaded .* from this browser/i);
  assert.deepEqual(prohibitedSubmissions, [], "Loading a local dataset in 16S must not create or submit an NCBI request.");

  // The same browser-local FASTA is reused in phylogenetics. The page is
  // one-click now, so restoration validates the input and enables Run without
  // clicking it, submitting a Galaxy workflow or claiming results.
  await page.goto(
    `${BASE}/phylo.html?project=${encodeURIComponent(registeredDataset.project_id)}&dataset=${encodeURIComponent(registeredDataset.id)}`,
    { waitUntil: "domcontentloaded" }
  );
  await page.waitForFunction((expected) => document.getElementById("phylo-fasta-text")?.value === expected, fasta, { timeout: 20000 });
  await page.waitForFunction(() => {
    const button = document.getElementById("phylo-run");
    return button && !button.disabled;
  }, null, { timeout: 20000 });
  assert.match(await page.locator("#phylo-fasta-stats").innerText(), /Valid multi-FASTA/i);
  assert.equal(await page.locator("#phylo-results").isHidden(), true,
    "Restoring a local FASTA must not execute the workflow or claim results.");
  assert.deepEqual(prohibitedSubmissions, [], "Local phylogenetics reuse must not submit a Galaxy workflow.");
  assert.deepEqual(rawSequencePosts, [], "The FASTA bytes must never appear in any POST made during local reuse.");

  // Return to Workbench before testing its one-click plan recommendation.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.waitForFunction((name) => {
    const project = document.getElementById("wb-project");
    return project && !project.hidden && document.getElementById("wb-view-name")?.textContent === name;
  }, projectName, { timeout: 30000 });
  await page.click('.wb-tab[data-view="datasets"]');
  // Register the three multiplexed microbiome inputs as metadata, optionally
  // retain their bytes in this browser, then restore them into the existing
  // Microbiome page. Restoration must not call plan, consent, run or Galaxy.
  const registeredBeforeBundle = datasetPosts.length;
  await page.locator("#wb-microbiome-bundle-details").evaluate((element) => { element.open = true; });
  await page.locator("#wb-mb-reads").setInputFiles({
    name: microbiomeFiles.reads.name, mimeType: microbiomeFiles.reads.mimeType, buffer: microbiomeBuffers.reads
  });
  await page.locator("#wb-mb-barcodes").setInputFiles({
    name: microbiomeFiles.barcodes.name, mimeType: microbiomeFiles.barcodes.mimeType, buffer: microbiomeBuffers.barcodes
  });
  await page.locator("#wb-mb-metadata").setInputFiles({
    name: microbiomeFiles.metadata.name, mimeType: microbiomeFiles.metadata.mimeType, buffer: microbiomeBuffers.metadata
  });
  await page.locator("#wb-mb-keep-local").check();
  const bundleResponsePromise = page.waitForResponse((response) => {
    try {
      const pathname = new URL(response.url()).pathname;
      return pathname.startsWith("/api/workspace/projects/")
        && pathname.endsWith("/datasets")
        && response.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 30000 });
  await page.click("#wb-mb-register-bundle");
  const bundleResponse = await bundleResponsePromise;
  assert.equal(bundleResponse.status(), 201, "The atomic metadata-only bundle endpoint must accept all three inputs.");
  const bundleResult = await bundleResponse.json();
  assert.equal(bundleResult?.count, 3, "The server must confirm three microbiome metadata records.");
  assert.equal(bundleResult?.created_count, 3, "A new QA project must create all three records atomically.");
  assert.equal(bundleResult?.reused_count, 0);
  assert.equal(bundleResult?.bytes_uploaded, false);
  assert.equal(bundleResult?.storage_policy, "metadata-only");
  assert.equal(Array.isArray(bundleResult?.datasets), true);
  assert.equal(bundleResult.datasets.length, 3);

  await page.waitForSelector('#wb-local-bundles a[data-local-dataset-handoff="microbiome"]', { timeout: 30000 });
  const microbiomeHref = await page.locator('#wb-local-bundles a[data-local-dataset-handoff="microbiome"]').getAttribute("href");
  const microbiomeUrl = new URL(microbiomeHref, BASE);
  assert.equal(microbiomeUrl.searchParams.get("project"), registeredDataset.project_id);

  // The endpoint is intentionally one atomic POST with a three-item datasets
  // array. Validate every input and returned owner-scoped record rather than
  // incorrectly expecting three independent HTTP requests.
  assert.equal(datasetPosts.length, registeredBeforeBundle + 1,
    "A microbiome bundle must be registered in exactly one atomic metadata request.");
  const bundleRequest = datasetPosts[registeredBeforeBundle];
  assert.deepEqual(Object.keys(bundleRequest ?? {}).sort(), ["datasets"]);
  assert.equal(Array.isArray(bundleRequest.datasets), true);
  assert.equal(bundleRequest.datasets.length, 3);
  assert.deepEqual(bundleRequest.datasets.map((item) => item.role), ["reads", "barcodes", "metadata"]);

  for (const role of ["reads", "barcodes", "metadata"]) {
    const submitted = bundleRequest.datasets.find((item) => item.role === role);
    const returned = bundleResult.datasets.find((item) => item.role === role);
    assert.ok(submitted, "Missing submitted " + role + " metadata.");
    assert.ok(returned?.dataset?.id, "Missing returned " + role + " dataset record.");
    assert.match(returned.dataset.id, /^ds_[0-9a-f]{16}$/);
    assert.equal(returned.dataset.project_id, registeredDataset.project_id);
    assert.equal(submitted.filename, microbiomeFiles[role].name);
    assert.equal(submitted.sha256, microbiomeHashes[role]);
    assert.equal(submitted.size_bytes, microbiomeBuffers[role].length);
    assert.equal(submitted.file_format, role === "metadata" ? "tsv" : "fastq");
    assert.equal(returned.dataset.sha256, microbiomeHashes[role]);
    assert.equal(returned.dataset.size_bytes, microbiomeBuffers[role].length);
    assert.equal(returned.dataset.file_format, role === "metadata" ? "tsv" : "fastq");
    assert.equal(returned.dataset.validation_state, "unvalidated");
    assert.equal(returned.dataset.source, "workbench-microbiome-bundle:" + role);
    assert.equal(microbiomeUrl.searchParams.get(role), returned.dataset.id,
      "The browser-local handoff must reference the server-returned " + role + " dataset.");
    const rawContent = microbiomeFiles[role].content;
    assert.equal(JSON.stringify(submitted).includes(rawContent), false,
      "Microbiome dataset registration must never contain the original " + role + " bytes.");
    assert.equal(JSON.stringify(returned.dataset).includes(rawContent), false,
      "The server dataset record must never include the original " + role + " bytes.");
  }
  assert.equal(rawSequencePosts.length, 0, "No raw FASTA/FASTQ/metadata bytes may be sent in a metadata POST.");

  await page.goto(new URL(microbiomeHref, BASE).toString(), { waitUntil: "domcontentloaded" });
  for (const [role, inputId] of [["reads", "mb-reads"], ["barcodes", "mb-barcodes"], ["metadata", "mb-metadata"]]) {
    await page.waitForFunction(({ inputId, filename }) => {
      const file = document.getElementById(inputId)?.files?.[0];
      return file && file.name === filename;
    }, { inputId, filename: microbiomeFiles[role].name }, { timeout: 20000 });
    const restoredText = await page.locator("#" + inputId).evaluate((input) => input.files[0].text());
    assert.equal(restoredText, microbiomeFiles[role].content, role + " bytes must be restored exactly.");
  }
  assert.match(await page.locator("#mb-local-bundle-status").textContent(), /all three files passed SHA-256 checks/i);
  assert.equal(await page.locator("#mb-plan").isHidden(), true, "Restoring files must not submit or display a plan.");
  assert.equal(await page.locator("#mb-approve-button").isEnabled(), false, "Restoring files must not approve a run.");
  assert.deepEqual(microbiomeWorkflowSubmissions, [], "Restoring a microbiome bundle must not submit consent or a run.");
  assert.deepEqual(prohibitedSubmissions, [], "Restoring a microbiome bundle must not upload to a provider.");

  // Return to Workbench before the metadata-only assistant plan check below.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.waitForFunction((name) => {
    const project = document.getElementById("wb-project");
    return project && !project.hidden && document.getElementById("wb-view-name")?.textContent === name;
  }, projectName, { timeout: 30000 });
  await page.click('.wb-tab[data-view="datasets"]');

  // The same project context should enable the one-click plan recommendation.
  // It calls the existing structured orchestration endpoint and must remain
  // an unsubmitted proposal; the prompt explicitly acknowledges metadata-only.
  await page.waitForFunction(() => {
    const button = document.getElementById("wb-orch-auto");
    return button && !button.disabled;
  }, null, { timeout: 30000 });
  const planRequestPromise = page.waitForRequest((request) => {
    try {
      return new URL(request.url()).pathname === "/api/assistant/orchestration/reason"
        && request.method() === "POST";
    } catch { return false; }
  }, { timeout: 60000 });
  const planResponsePromise = page.waitForResponse((response) => {
    try {
      return new URL(response.url()).pathname === "/api/assistant/orchestration/reason"
        && response.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 180000 });
  await page.click("#wb-orch-auto");
  let planRequest;
  let planResponse;
  try {
    [planRequest, planResponse] = await Promise.all([planRequestPromise, planResponsePromise]);
  } catch (error) {
    console.log("LIVE_STAGING_WORKBENCH_PLAN_TRANSPORT_DIAGNOSTIC " + JSON.stringify({
      orchestration_request_seen: orchestrationRequests.length > 0,
      orchestration_request_count: orchestrationRequests.length,
      orchestration_request_failures: orchestrationRequestFailures.slice(-5),
      wait_error: error?.name ?? "Error"
    }));
    throw error;
  }
  const planPayload = planRequest.postDataJSON();
  const planBody = await planResponse.json();
  if (planResponse.status() !== 200) {
    const validation = planBody?.app_state?.validation ?? {};
    console.log("LIVE_STAGING_WORKBENCH_PLAN_FAILURE", JSON.stringify({
      http_status: planResponse.status(),
      error_type: planBody?.type ?? null,
      reason: planBody?.reason ?? null,
      provider_reason: validation.provider_reason ?? null,
      provider_error_code: validation.provider_error_code ?? null,
      provider_http_status: validation.provider_http_status ?? null,
      provider_failure_class: validation.provider_failure_class ?? null,
      provider_response_received: validation.provider_response_received ?? null,
      provider_finish_reason: validation.provider_finish_reason ?? null,
      provider_output_text_length: validation.provider_output_text_length ?? null,
      provider_tool_calls_count: validation.provider_tool_calls_count ?? null,
      provider_output_tokens: validation.provider_output_tokens ?? null,
      provider_total_tokens: validation.provider_total_tokens ?? null,
      provider_refusal_present: validation.provider_refusal_present ?? null,
      error_count: Array.isArray(validation.errors) ? validation.errors.length : null,
      validation_errors: Array.isArray(validation.errors) ? validation.errors.slice(0, 6).map((item) => String(item).slice(0, 240)) : [],
      model_field_shapes: validation.model_field_shapes ?? null
    }));
  }
  // This is a live staging AI acceptance, not merely a safety-fallback
  // check. A deterministic fallback is valid product behavior during outages,
  // but it must NOT count as proof that model-backed planning works.
  assert.equal(planResponse.status(), 200,
    "Live Workbench auto-planning must return a successful structured response; provider outages and deterministic fallbacks must fail this acceptance.");
  assert.equal(planBody?.available, true);
  assert.equal(planPayload?.project?.startsWith?.("proj_") ?? false, true,
    "The auto-plan request must be bound to the current project.");
  assert.match(planPayload?.question ?? "", /metadata-only/i);
  assert.equal((planPayload?.question ?? "").includes(fasta), false,
    "The metadata-only prompt must never contain raw FASTA sequence text.");
  assert.ok(planBody && typeof planBody === "object");
  assert.ok(planBody.app_state && typeof planBody.app_state === "object",
    "The response must include the server's verified project/catalog state.");
  assert.equal(planBody.generated?.by, "model",
    "A passing live AI acceptance must include an actual model-generated section.");
  assert.equal(planBody.generated?.test_double, false,
    "A test double or offline fixture must never count as live model success.");
  assert.equal(planBody.generated?.evidence_status, "unverified",
    "Model phrasing must remain explicitly unverified and separate from scientific evidence.");
  assert.equal(typeof planBody.generated?.provider, "string");
  assert.ok(planBody.generated.provider.length > 0);
  assert.equal(typeof planBody.generated?.model, "string");
  assert.ok(planBody.generated.model.length > 0);
  assert.equal(planBody.app_state.validation?.valid, true,
    "The real model response must pass the structured orchestration contract.");
  assert.equal(planBody.app_state.validation?.model_response_received, true);
  assert.ok(planBody.app_state.plan && typeof planBody.app_state.plan === "object",
    "The server must return its catalog-checked plan state.");
  assert.equal(planBody.app_state.execution?.submitted, false,
    "A model-generated proposal must remain unsubmitted until explicit approval.");
  assert.equal(planBody.app_state.execution?.requires_approval, true,
    "The model must never bypass the existing human approval gate.");
  assert.deepEqual(prohibitedSubmissions, [], "Auto-planning must not approve, upload or execute a scientific workflow.");
  assert.equal(pageErrors.length, 0, "Workbench automation must not raise browser exceptions.");

  // Reuse this exact model recommendation in AI Workspace, without submitting
  // another plan request or bypassing its review/approval controls.
  await page.waitForSelector("#wb-orch-open-ai", { timeout: 15000 });
  const aiWorkspaceUrlWait = page.waitForURL((url) => url.pathname === "/ai" || url.pathname.endsWith("/ai.html"), { timeout: 30000 });
  await page.click("#wb-orch-open-ai");
  await aiWorkspaceUrlWait;
  const handoffProject = new URL(page.url()).searchParams.get("project");
  await page.waitForFunction((expectedProject) =>
    document.getElementById("question")?.value.includes("Recommend the single best next research analysis")
      && document.getElementById("project-id")?.value === expectedProject
      && document.getElementById("workbench-handoff")?.hidden === false,
    handoffProject, { timeout: 30000 });
  await page.waitForFunction((expectedFasta) =>
    document.getElementById("fasta-text")?.value === expectedFasta, fasta, { timeout: 30000 });
  assert.equal(await page.locator("#fasta-file").evaluate((input) => input.files?.[0]?.name), "autopilot_test.fasta");
  assert.match(await page.locator("#workbench-handoff-content").innerText(), /Model recommendation/);
  assert.match(await page.locator("#workbench-handoff-provenance").innerText(), /unverified/i);
  assert.match(await page.locator("#workbench-handoff-status").innerText(), /SHA-256/i);
  assert.equal(await page.locator("#plan-panel").isHidden(), true, "Handoff must not build or approve an AI Workspace plan.");
  assert.equal(await page.locator("#results-panel").isHidden(), true, "Handoff must not produce a result.");
  assert.equal(aiWorkspacePlanPosts.length, 0, "Opening the handoff must not POST /api/ai/requests.");
  assert.equal(await page.evaluate(() => sessionStorage.getItem("smartbio.workbench-ai-handoff.v1")), null,
    "The recommendation envelope must be consumed once.");
  assert.equal(new URL(page.url()).search.includes("ACGT"), false,
    "Sequence content must never be placed in the destination URL.");

  console.log("LIVE_STAGING_WORKBENCH_AUTOPILOT " + JSON.stringify({
    auth: { session_verified: identity.session_verified, authenticated: identity.authenticated },
    project: { auto_opened_on_reload: true, project_id_in_url_required: false },
    local_file_metadata: {
      filename_filled: true, size_bytes: fileBytes.length, sha256_verified: true,
      format: "fasta", local_file_upload_requests: 0
    },
    dataset_registration: {
      http_status: registrationResponse.status(),
      metadata_records: 1 + bundleResult.count,
      registration_requests: datasetPosts.length,
      raw_file_bytes_sent: false,
      browser_local_copy_opted_in: true,
      sha256_reverified_on_restore: true
    },
    cross_tool_handoff: {
      sixteen_prefilled: true,
      phylogenetics_prefilled: true,
      galaxy_approval_still_required: true,
      raw_sequence_post_count: rawSequencePosts.length
    },
    microbiome_bundle: {
      metadata_records_registered: bundleResult.count,
      registration_requests: 1,
      reads_fastq_restored: true,
      barcode_fastq_restored: true,
      metadata_tsv_restored: true,
      sha256_verified_for_all_files: true,
      consent_or_run_submitted: microbiomeWorkflowSubmissions.length > 0
    },
    auto_plan: {
      http_status: planResponse.status(),
      model_plan_generated: planBody.generated?.by === "model",
      model_test_double: planBody.generated?.test_double ?? null,
      generated_by: planBody.generated?.by ?? null,
      provider: typeof planBody.generated?.provider === "string" ? planBody.generated.provider.slice(0, 80) : null,
      model: typeof planBody.generated?.model === "string" ? planBody.generated.model.slice(0, 120) : null,
      evidence_status: planBody.generated?.evidence_status ?? null,
      plan_step_count: Array.isArray(planBody.app_state?.plan?.steps) ? planBody.app_state.plan.steps.length : null,
      reason: typeof planBody.reason === "string" ? planBody.reason.slice(0, 80) : null,
      type: typeof planBody.type === "string" ? planBody.type.slice(0, 100) : null,
      provider_reason: typeof planBody.app_state?.validation?.provider_reason === "string"
        ? planBody.app_state.validation.provider_reason.slice(0, 80) : null,
      provider_failure_class: planBody.app_state?.validation?.provider_failure_class ?? null,
      provider_error_code: planBody.app_state?.validation?.provider_error_code ?? null,
      provider_http_status: planBody.app_state?.validation?.provider_http_status ?? null,
      provider_response_received: planBody.app_state?.validation?.provider_response_received === true,
      provider_finish_reason: planBody.app_state?.validation?.provider_finish_reason ?? null,
      provider_output_text_length: planBody.app_state?.validation?.provider_output_text_length ?? null,
      provider_tool_calls_count: planBody.app_state?.validation?.provider_tool_calls_count ?? null,
      provider_output_tokens: planBody.app_state?.validation?.provider_output_tokens ?? null,
      provider_total_tokens: planBody.app_state?.validation?.provider_total_tokens ?? null,
      provider_refusal_present: planBody.app_state?.validation?.provider_refusal_present ?? null,
      model_response_received: planBody.app_state?.validation?.model_response_received === true,
      sources_evidence_shape: planBody.app_state?.validation?.model_field_shapes?.sources_evidence ?? null,
      validation_error_codes: Array.isArray(planBody.app_state?.validation?.errors)
        ? planBody.app_state.validation.errors.slice(0, 20).map((item) => String(item).slice(0, 120))
        : [],
      project_bound: true,
      metadata_only_prompt: true,
      app_state_present: true,
      submitted_or_executed: false
    },
    ai_workspace_handoff: {
      opened: true,
      project_and_question_prefilled: true,
      fasta_restored_and_sha256_reverified: true,
      recommendation_visible_as_unverified: true,
      plan_requests_before_review: aiWorkspacePlanPosts.length,
      plan_or_execution_submitted: false
    },
    prohibited_scientific_submissions: prohibitedSubmissions.length,
    browser_exceptions: pageErrors.length
  }));
} finally {
  await context.close();
  await browser.close();
}
