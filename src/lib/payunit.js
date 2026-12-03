/**
 * Frontend client for Payunit payment gateway integration.
 */

/**
 * Initiates a Payunit transaction and returns both the PayUnit transaction ID and hosted page URL.
 * 
 * @param {number|string} amount - The total amount to charge.
 * @param {string} transactionId - Unique identifier for the transaction (e.g., ticket_id).
 * @param {string} returnUrl - URL to redirect the user back to after payment.
 * @param {string} notifyUrl - Optional webhook URL for server-to-server confirmation.
 * @returns {Promise<{payunitTransactionId: string, transactionUrl: string}>}
 */
export async function initializePayment(amount, transactionId, returnUrl, notifyUrl = "") {
  const reqBody = {
    total_amount: parseInt(amount, 10),
    currency: "XAF",
    transaction_id: transactionId,
    return_url: returnUrl,
    payment_country: "CM"
  };

  if (notifyUrl) {
    reqBody.notify_url = notifyUrl;
  }

  const response = await fetch(`/api/payunit-initialize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(reqBody),
  });

  const data = await response.json();

  if (!response.ok || data.status !== "SUCCESS") {
    console.error("Payunit Init Error:", data);
    throw new Error(data.message || "Failed to initialize Payunit transaction");
  }

  // Return PayUnit's assigned transaction_id (needed for makepayment) and the hosted page URL
  return {
    payunitTransactionId: data.data.transaction_id,
    transactionUrl: data.data.transaction_url,
  };
}

/**
 * Normalizes a Cameroon phone number to local 9-digit format (e.g. 694630503)
 * without silently mangling 10+ digit typos.
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeCameroonPhone(raw = "") {
  let digits = String(raw).replace(/\D/g, "");
  if (digits.startsWith("00237") && digits.length === 14) {
    digits = digits.slice(5);
  } else if (digits.startsWith("237") && digits.length === 12) {
    digits = digits.slice(3);
  }
  return digits;
}

/**
 * Detects Cameroon mobile money operator from standard phone prefixes.
 * Returns "CM_MTNMOMO", "CM_ORANGE", or "" if unclear.
 *
 * @param {string} raw
 * @returns {string}
 */
export function detectCameroonGateway(raw = "") {
  const digits = normalizeCameroonPhone(raw);
  if (/^(67|650|651|652|653|654|680|681|682|683)/.test(digits)) {
    return "CM_MTNMOMO";
  }
  if (/^(69|655|656|657|658|659|686|687|688|689)/.test(digits)) {
    return "CM_ORANGE";
  }
  return "";
}

/**
 * Initiates a direct Mobile Money USSD push (no redirect).
 * 
 * @param {number|string} amount - The total amount to charge.
 * @param {string} transactionId - Unique identifier for the transaction (e.g., ticket_id).
 * @param {string} phoneNumber - The customer's mobile money phone number.
 * @param {string} returnUrl - URL required by the API.
 * @param {string} notifyUrl - Optional webhook URL.
 * @returns {Promise<object>} The payment response data.
 */
export async function makeDirectPayment(amount, transactionId, phoneNumber, returnUrl, explicitGateway = "", notifyUrl = "") {
  // Format phone number to local 9-digit format (e.g. 6xxxxxxxx)
  const formattedNumber = normalizeCameroonPhone(phoneNumber);
  
  // Use explicitly selected gateway (from user choice), or fallback to auto-detect
  let gateway = explicitGateway;
  if (!gateway) {
    gateway = detectCameroonGateway(formattedNumber) || "CM_ORANGE";
  }

  const reqBody = {
    gateway: gateway,
    amount: parseInt(amount, 10),
    transaction_id: transactionId,
    phone_number: formattedNumber,
    currency: "XAF",
    paymentType: "button",
    return_url: returnUrl
  };

  if (notifyUrl) {
    reqBody.notify_url = notifyUrl;
  }

  const response = await fetch(`/api/payunit-makepayment`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(reqBody),
  });

  const data = await response.json();

  if (!response.ok || (data.status !== "SUCCESS" && data.status !== "PENDING_TIMEOUT")) {
    console.error("Payunit MakePayment Error:", data);
    throw new Error(data.message || "Failed to push mobile money prompt");
  }

  return data.data || { transaction_id: transactionId, transaction_status: "PENDING" };
}

/**
 * Polls the transaction status from Payunit.
 * 
 * @param {string} transactionId - Unique identifier for the transaction (e.g., ticket_id).
 * @returns {Promise<object>} The payment status data.
 */
export async function checkTransactionStatus(transactionId) {
  const response = await fetch(`/api/payunit-status?transactionId=${encodeURIComponent(transactionId)}`, {
    method: "GET",
    headers: { "Content-Type": "application/json" },
  });

  const data = await response.json();

  if (!response.ok || data.status !== "SUCCESS") {
    throw new Error(data.message || "Failed to check transaction status");
  }

  return data.data;
}

/**
 * Strips HTML error pages (e.g. Cloudflare 521/502) into a short safe string
 * suitable for tooltips or database storage.
 *
 * @param {string} rawMessage
 * @returns {string}
 */
export function sanitizeRawPayunitMessage(rawMessage) {
  if (!rawMessage || typeof rawMessage !== "string") return "";
  const trimmed = rawMessage.trim();
  if (/<!doctype|<html|<head|<body/i.test(trimmed)) {
    const codeMatch = trimmed.match(/\b(500|502|503|504|520|521|522|523|524)\b/);
    return codeMatch
      ? `PayUnit gateway server error (HTTP ${codeMatch[1]})`
      : "PayUnit gateway returned an HTML server error page";
  }
  return trimmed;
}

/**
 * Translates raw PayUnit / Orange Money / MTN MoMo technical error strings into
 * clear, user-friendly labels for both checkout (EN/FR) and the admin portal.
 *
 * @param {string} rawMessage
 * @param {{ lang?: string, concise?: boolean }} [options]
 * @returns {string}
 */
export function formatPayunitError(rawMessage, { lang = "en", concise = false } = {}) {
  const cleaned = sanitizeRawPayunitMessage(rawMessage);
  if (!cleaned) {
    if (concise) return "Payment failed";
    return lang === "fr"
      ? "Le paiement a échoué. Veuillez réessayer."
      : "Payment failed. Please try again.";
  }

  const lower = cleaned.toLowerCase();

  // 1. Gateway / Cloudflare outage (521, 502, 503, 504, HTML error page)
  if (
    lower.includes("gateway server error") ||
    lower.includes("html server error") ||
    lower.includes("web server is down") ||
    lower.includes("error code 521") ||
    lower.includes("bad gateway") ||
    lower.includes("service unavailable") ||
    lower.includes("payunit proxy failed") ||
    /\b(502|503|504|520|521|522|523|524)\b/.test(lower)
  ) {
    const codeMatch = cleaned.match(/\b(502|503|504|520|521|522|523|524)\b/);
    const codeSuffix = codeMatch ? ` (${codeMatch[1]})` : "";
    if (concise) return `PayUnit server unavailable${codeSuffix}`;
    return lang === "fr"
      ? "La passerelle de paiement est temporairement indisponible. Aucun montant n'a été débité — veuillez réessayer dans une minute."
      : "The payment gateway is temporarily unavailable. No money was deducted — please try again in a minute.";
  }

  // 2. MTN MoMo combined catch-all ("Low balance, payee limit reached or not allowed")
  // MTN returns this single message for insufficient funds, daily/wallet limits, OR invalid/unregistered/restricted wallets.
  if (
    lower.includes("low balance") &&
    (lower.includes("limit") || lower.includes("not allowed"))
  ) {
    if (concise) return "MTN: Low balance, limit reached, or account not allowed";
    return lang === "fr"
      ? "MTN MoMo a refusé ce paiement : solde insuffisant, plafond journalier atteint, ou ce numéro n'est pas autorisé/actif sur MTN MoMo. Vérifiez votre solde, vos limites et le numéro, puis réessayez."
      : "MTN MoMo declined this payment: insufficient balance, wallet/daily limit reached, or this number is not active/allowed for MoMo payments. Please check your number, balance, and wallet limits, then try again.";
  }

  // 3. Insufficient balance / Orange Money residual minimum balance / MTN low balance
  if (
    lower.includes("residual minimum balance") ||
    lower.includes("insufficient") ||
    lower.includes("low balance") ||
    lower.includes("not enough funds") ||
    lower.includes("balance limit") ||
    lower.includes("solde insuffisant")
  ) {
    if (concise) return "Insufficient Mobile Money balance";
    return lang === "fr"
      ? "Solde Mobile Money insuffisant. Vérifiez que votre compte couvre le montant total affiché, puis réessayez."
      : "Insufficient Mobile Money balance. Please make sure your wallet covers the total shown and try again.";
  }

  // 3. Wallet limit reached / transaction not allowed
  if (
    lower.includes("limit reached") ||
    lower.includes("not allowed") ||
    lower.includes("max limit") ||
    lower.includes("plafond") ||
    lower.includes("payer limit") ||
    lower.includes("payee limit")
  ) {
    if (concise) return "Wallet limit reached or not allowed";
    return lang === "fr"
      ? "Le plafond de votre compte Mobile Money est atteint ou cette opération n'est pas autorisée. Vérifiez vos limites ou essayez un autre numéro."
      : "Your Mobile Money wallet limit was reached or this transaction isn't allowed on this account. Please check your limits or try another number.";
  }

  // 4. Wrong PIN / authorization failed
  if (
    lower.includes("wrong pin") ||
    lower.includes("invalid pin") ||
    lower.includes("incorrect pin") ||
    lower.includes("code secret") ||
    lower.includes("unauthorized") ||
    lower.includes("not authorized") ||
    lower.includes("authentication failed")
  ) {
    if (concise) return "Wrong PIN or authorization failed";
    return lang === "fr"
      ? "Échec de l'autorisation (code PIN incorrect ou non confirmé). Veuillez réessayer en saisissant correctement votre code PIN."
      : "Payment authorization failed (incorrect PIN or unconfirmed prompt). Please try again and enter your Mobile Money PIN carefully.";
  }

  // 5. Cancelled or declined by customer
  if (
    lower.includes("cancel") ||
    lower.includes("rejected") ||
    lower.includes("declined") ||
    lower.includes("aborted") ||
    lower.includes("annul") ||
    lower.includes("refus")
  ) {
    if (concise) return "Cancelled or declined by customer";
    return lang === "fr"
      ? "Le paiement a été annulé ou refusé sur votre téléphone. Aucun montant n'a été débité — vous pouvez réessayer quand vous voulez."
      : "Payment was cancelled or declined on your phone. No money was deducted — you can try again whenever you're ready.";
  }

  // 6. Timeout / expired
  if (lower.includes("timed out") || lower.includes("timeout") || lower.includes("expired") || lower.includes("expir")) {
    if (concise) return "Timed out waiting for confirmation";
    return lang === "fr"
      ? "Le délai de confirmation a expiré. Si vous avez déjà validé sur votre téléphone, vérifiez « Mes billets » avec votre numéro avant de réessayer."
      : "Payment confirmation timed out. If you already approved the prompt on your phone, check 'My Tickets' with your phone number before trying again.";
  }

  // 7. Invalid phone number / unregistered Mobile Money wallet / wrong operator
  if (
    lower.includes("beneficiaire introuvable") ||
    lower.includes("bénéficiaire introuvable") ||
    lower.includes("beneficiary not found") ||
    lower.includes("invalid phone") ||
    lower.includes("invalid number") ||
    lower.includes("subscriber") ||
    lower.includes("account not found") ||
    lower.includes("msisdn") ||
    lower.includes("does not exist") ||
    lower.includes("not registered")
  ) {
    if (concise) return "Invalid number or no active MoMo wallet";
    return lang === "fr"
      ? "Ce numéro ne correspond pas à un compte Mobile Money actif pour l'opérateur choisi. Vérifiez le numéro (9 chiffres) et l'opérateur (MTN / Orange) puis réessayez."
      : "This phone number doesn't match an active Mobile Money wallet for the selected operator. Please double-check the 9-digit number and operator (MTN / Orange) and try again.";
  }

  // 8. Generic PayUnit makepayment rejection
  if (lower.includes("payment request failed")) {
    if (concise) return "Rejected by provider (click Verify for details)";
    return lang === "fr"
      ? "Le paiement n'a pas pu aboutir. Cela signifie généralement un solde insuffisant pour le montant total (frais inclus), un mauvais opérateur pour ce numéro, ou qu'il faut composer #150*50# (Orange) / *126# (MTN) pour autoriser le paiement."
      : "Payment request failed. This usually means insufficient balance for the full total (including the processing fee), the wrong provider for this number, or that you need to dial #150*50# (Orange) / *126# (MTN) to authorize payments.";
  }

  return cleaned;
}

/**
 * Returns a structured customer-friendly checklist when MTN MoMo returns its
 * combined catch-all rejection ("Low balance, payee limit reached or not allowed"),
 * so the buyer can immediately check which of the 3 causes applies.
 *
 * @param {string} rawMessage
 * @param {{ phone?: string, amount?: number, currency?: string, lang?: string }} [ctx]
 * @returns {{ title: string, items: string[] } | null}
 */
export function getPayunitErrorChecklist(rawMessage, { phone = "", amount = 0, currency = "XAF", lang = "en" } = {}) {
  const lower = sanitizeRawPayunitMessage(rawMessage).toLowerCase();
  if (!lower) return null;

  const isMtnCombined =
    lower.includes("low balance") && (lower.includes("limit") || lower.includes("not allowed"));

  if (!isMtnCombined) return null;

  const cleanPhone = normalizeCameroonPhone(phone);
  const formattedPhone = cleanPhone.length === 9
    ? `+237 ${cleanPhone.slice(0, 3)} ${cleanPhone.slice(3, 6)} ${cleanPhone.slice(6)}`
    : phone || "your MTN number";
  const formattedAmount = amount > 0 ? `${Number(amount).toLocaleString()} ${currency}` : "the total shown";

  if (lang === "fr") {
    return {
      title: "MTN MoMo n'a pas pu valider ce paiement",
      items: [
        `Vérifiez le numéro saisi : ${formattedPhone} doit être un compte MTN MoMo actif.`,
        `Composez *126# pour vérifier que votre solde couvre ${formattedAmount}.`,
        "Vérifiez que votre plafond journalier MTN MoMo n'est pas atteint.",
      ],
    };
  }

  return {
    title: "MTN MoMo couldn't process this payment",
    items: [
      `Verify the number entered: ${formattedPhone} must be an active MTN MoMo account.`,
      `Dial *126# to confirm your balance covers ${formattedAmount}.`,
      "Check that your MTN MoMo daily transaction limit hasn't been reached.",
    ],
  };
}
