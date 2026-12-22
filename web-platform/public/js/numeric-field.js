// Reads one optional numeric filter. A bad value is reported beside the field and
// returned as `error`; it is never silently replaced by a default.
export function readNumericField(input, {
  label, min = -Infinity, max = Infinity, integer = false, blankValue = 0
} = {}) {
  const raw = String(input.value ?? "").trim();
  let error = "";
  let value = blankValue;
  if (input.validity?.badInput) {
    error = label + " must be a valid number.";
  } else if (raw !== "") {
    value = Number(raw);
    if (!Number.isFinite(value)) {
      error = label + " must be a finite number.";
    } else if (value < min || value > max) {
      if (min === 0 && max === Infinity) error = label + " must be zero or greater.";
      else error = label + " must be between " + min + " and " + max + ".";
    } else if (integer && !Number.isInteger(value)) {
      error = label + " must be a whole number.";
    }
  }
  input.setAttribute("aria-invalid", error ? "true" : "false");
  input.setCustomValidity(error);
  const group = input.closest(".field-group");
  let note = group?.querySelector('[data-field-validation="' + input.id + '"]');
  if (error) {
    if (!note && group) {
      note = document.createElement("small");
      note.className = "input-error";
      note.dataset.fieldValidation = input.id;
      note.setAttribute("role", "alert");
      input.insertAdjacentElement("afterend", note);
    }
    if (note) note.textContent = error;
  } else if (note) {
    note.remove();
  }
  return { input, value: error ? null : value, error };
}

// The filters can sit in a collapsed section: open it so the marked field is visible.
export function firstFieldError(fields) {
  const bad = fields.find((field) => field.error);
  if (!bad) return null;
  for (let node = bad.input.parentElement; node; node = node.parentElement) {
    if (node.tagName === "DETAILS") node.open = true;
  }
  return bad.error;
}
