export const $ = id => document.getElementById(id);
export function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function button(text, action) {
  const element = node("button", text);
  element.type = "button";
  element.addEventListener("click", action);
  return element;
}

export function options(select, values, placeholder, preferred = select.value) {
  select.replaceChildren(...(placeholder == null ? [] : [new Option(placeholder, "")]),
    ...values.map(value => Array.isArray(value) ? new Option(value[1], value[0]) : new Option(value, value)));
  if (Array.from(select.options).some(option => option.value === preferred)) select.value = preferred;
}

export function accountCurrencies(accounts) {
  return [...new Set(accounts.map(account => account.currency))].sort();
}

export function setStatus(id, text, error = false) {
  const element = $(id);
  element.textContent = text;
  element.classList.toggle("error", error);
}

export function api(path, query, method = "GET", body, signal) {
  const timeout = AbortSignal.timeout(20_000);
  return request(path, query, {
    method, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

export async function request(path, query, options) {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query ?? {})) {
    if (Array.isArray(value)) for (const item of value.length ? value : [""]) search.append(name, item);
    else if (value !== "" && value != null) search.append(name, value);
  }
  // A write may have committed even if the browser didn't receive its reply.
  const recovery = options.method === "GET" || path === "import/pdf" || path.endsWith("/preview")
    ? "Check the connection and try again."
    : "Check the connection, then refresh to see whether your changes were saved.";
  let response;
  try { response = await fetch("/apps/accounts/api/" + path + (search.size ? "?" + search : ""), options); }
  catch {
    if (options.signal?.reason?.name === "TimeoutError") {
      throw new Error(`The browser timed out without an HTTP response. ${recovery}`);
    }
    options.signal?.throwIfAborted(); // The import form separately ignores a cancelled selection.
    throw new Error(`The browser received no HTTP response. ${recovery}`);
  }
  let data;
  try { data = await response.json(); }
  catch {
    if (options.signal?.reason?.name === "TimeoutError") {
      throw new Error(`The browser timed out reading the response (HTTP ${response.status}). ${recovery}`);
    }
    options.signal?.throwIfAborted();
    throw new Error(`The browser could not read an Accounts response (HTTP ${response.status}). ${recovery}`);
  }
  if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : `Accounts request failed (HTTP ${response.status}).`);
  return data;
}

const groupedInteger = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
export function money(minor, currency, digits, code = true) {
  const amount = BigInt(Math.abs(minor));
  const divisor = 10n ** BigInt(digits[currency]);
  return (minor < 0 ? "−" : "") + groupedInteger.format(amount / divisor) +
    (divisor === 1n ? "" : "." + (amount % divisor).toString().padStart(digits[currency], "0")) + (code ? " " + currency : "");
}

export function signedMoney(row, digits) {
  return (row.amountIn ? "+" : "") + money(row.amountIn - row.amountOut, row.currency, digits);
}

export function pairControls(taxonomy, category, subcategory, preferred = subcategory.value) {
  options(subcategory, taxonomy[category.value] ?? [], "—", preferred);
  subcategory.disabled = !category.value;
}