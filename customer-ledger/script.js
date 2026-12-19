const BACKUP_FORMAT = "benson-ledger-encrypted";
const BACKUP_VERSION = 3;
const PBKDF2_ITERATIONS = 310000;
const DEFAULT_CURRENCY = "USD";
const CATEGORIES = {
  income: ["Salary", "Business", "Gift", "Family support", "Investment", "Other"],
  expense: ["Living expenses", "Food", "Transport", "Housing", "Bills", "Health", "Shopping", "Family support", "Other"]
};

const authScreen = document.querySelector("#auth-screen");
const authForm = document.querySelector("#auth-form");
const authEmail = document.querySelector("#auth-email");
const signupEmail = document.querySelector("#signup-email");
const authPassword = document.querySelector("#auth-password");
const authMessage = document.querySelector("#auth-message");
const billingScreen = document.querySelector("#billing-screen");
const billingMessage = document.querySelector("#billing-message");
const exemptionRequestDialog = document.querySelector("#exemption-request-dialog");
const exemptionRequestForm = document.querySelector("#exemption-request-form");
const exemptionRequestMessage = document.querySelector("#exemption-request-message");
const exemptionRequestStatus = document.querySelector("#exemption-request-status");
const ownerDashboard = document.querySelector("#owner-dashboard");
const ownerDashboardMessage = document.querySelector("#owner-dashboard-message");
const app = document.querySelector("#ledger-app");
const syncStatus = document.querySelector("#sync-status");
const currencyInput = document.querySelector("#currency");
const monthFilter = document.querySelector("#month-filter");
const transactionDialog = document.querySelector("#transaction-dialog");
const transactionForm = document.querySelector("#transaction-form");
const transactionMessage = document.querySelector("#transaction-message");
const transactionCategory = document.querySelector("#category");
const transactionTypeInput = document.querySelector("#transaction-type");
const transactionIdInput = document.querySelector("#transaction-id");
const descriptionInput = document.querySelector("#description");
const amountInput = document.querySelector("#amount");
const dateInput = document.querySelector("#date");
const noteInput = document.querySelector("#note");
const loanDialog = document.querySelector("#loan-dialog");
const loanForm = document.querySelector("#loan-form");
const loanMessage = document.querySelector("#loan-message");
const debtDialog = document.querySelector("#debt-dialog");
const debtForm = document.querySelector("#debt-form");
const debtMessage = document.querySelector("#debt-message");
const debtRepaymentDialog = document.querySelector("#debt-repayment-dialog");
const debtRepaymentForm = document.querySelector("#debt-repayment-form");
const savingsDialog = document.querySelector("#savings-dialog");
const savingsForm = document.querySelector("#savings-form");
const savingsMessage = document.querySelector("#savings-message");
const restoreDialog = document.querySelector("#restore-dialog");
const restoreForm = document.querySelector("#restore-form");
const restoreFileInput = document.querySelector("#restore-file");
const restoreMessage = document.querySelector("#restore-message");

let client = null;
let session = null;
const ledgerAccessRole = "owner";
let revision = 0;
let ledger = emptyLedger();
let activeView = "overview";
let saveQueue = Promise.resolve();
let restoreFile = null;
let activationPromise = null;
let subscription = null;
let authAction = "signin";
let accessExpiryTimer = null;
let passwordRecoveryActive = false;
let isOwnerAccount = false;
let hasPendingExemptionRequest = false;

function emptyLedger() {
  return { currency: DEFAULT_CURRENCY, transactions: [], loans: [], debts: [], savings: [] };
}

function setMessage(element, message, success = false) {
  element.textContent = message;
  element.className = success ? "status-message success" : "status-message";
}

function setSyncStatus(message, isError = false) {
  syncStatus.textContent = message;
  syncStatus.style.color = isError ? "var(--expense)" : "";
}

function localDateString(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00`);
  return !Number.isNaN(date.getTime()) && localDateString(date) === value;
}

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function formatAmount(value) {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: ledger.currency,
    maximumFractionDigits: 2
  }).format(value);
}

function encodeBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function deriveKey(passphrase, salt) {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptPayload(value, key, salt) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return {
    salt: encodeBase64(salt),
    iv: encodeBase64(iv),
    ciphertext: encodeBase64(new Uint8Array(ciphertext))
  };
}

async function decryptPayload(payload, key) {
  const salt = decodeBase64(payload.salt);
  const iv = decodeBase64(payload.iv);
  if (salt.length !== 16 || iv.length !== 12 || typeof payload.ciphertext !== "string") {
    throw new Error("The encrypted ledger data is damaged.");
  }
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    decodeBase64(payload.ciphertext)
  );
  return JSON.parse(new TextDecoder().decode(plaintext));
}

function validMoney(value, allowZero = false) {
  return Number.isFinite(value) && (allowZero ? value >= 0 : value > 0) && value < 1000000000000;
}

function validateLedger(value) {
  if (!value || typeof value !== "object") throw new Error("The ledger data is not valid.");
  const currencies = ["USD", "ZWG", "ZAR"];
  if (!currencies.includes(value.currency)) throw new Error("The ledger has an unsupported currency.");
  if (!Array.isArray(value.transactions) || !Array.isArray(value.loans) || !Array.isArray(value.savings)) {
    throw new Error("The ledger data is incomplete or damaged.");
  }

  const transactions = value.transactions.map(item => {
    if (
      !item || typeof item.id !== "string" || typeof item.description !== "string" ||
      typeof item.category !== "string" || typeof item.note !== "string" ||
      !["income", "expense"].includes(item.type) || !validMoney(item.amount) || !isValidDate(item.date)
    ) throw new Error("The ledger contains an invalid transaction.");
    return {
      id: item.id,
      description: item.description.slice(0, 100),
      category: item.category.slice(0, 60),
      note: item.note.slice(0, 180),
      type: item.type,
      amount: item.amount,
      date: item.date
    };
  });

  const loans = value.loans.map(item => {
    if (
      !item || typeof item.id !== "string" || typeof item.name !== "string" ||
      typeof item.phone !== "string" || typeof item.note !== "string" ||
      !validMoney(item.amount) || !isValidDate(item.date) ||
      (item.dueDate && !isValidDate(item.dueDate)) || !Array.isArray(item.payments) ||
      (item.fundingType !== undefined && item.fundingType !== "" && !["account", "other"].includes(item.fundingType)) ||
      (item.fundingSource !== undefined && typeof item.fundingSource !== "string") ||
      (item.fundingIncomeTransactionId !== undefined && typeof item.fundingIncomeTransactionId !== "string") ||
      (item.fundingExpenseTransactionId !== undefined && typeof item.fundingExpenseTransactionId !== "string")
    ) throw new Error("The ledger contains an invalid loan.");
    const payments = item.payments.map(payment => {
      if (
        !payment || typeof payment.id !== "string" || !validMoney(payment.amount) ||
        !isValidDate(payment.date) ||
        (payment.transactionId !== undefined && typeof payment.transactionId !== "string")
      ) {
        throw new Error("The ledger contains an invalid loan repayment.");
      }
      return {
        id: payment.id,
        amount: payment.amount,
        date: payment.date,
        transactionId: payment.transactionId || ""
      };
    });
    if (payments.reduce((sum, payment) => sum + payment.amount, 0) > item.amount + 0.01) {
      throw new Error("A loan's repayments exceed the original amount.");
    }
    return {
      id: item.id,
      name: item.name.slice(0, 100),
      phone: item.phone.slice(0, 30),
      amount: item.amount,
      date: item.date,
      dueDate: item.dueDate || "",
      note: item.note.slice(0, 180),
      fundingType: item.fundingType || "",
      fundingSource: typeof item.fundingSource === "string" ? item.fundingSource.slice(0, 100) : "",
      fundingIncomeTransactionId: typeof item.fundingIncomeTransactionId === "string" ? item.fundingIncomeTransactionId : "",
      fundingExpenseTransactionId: typeof item.fundingExpenseTransactionId === "string" ? item.fundingExpenseTransactionId : "",
      payments
    };
  });

  if (value.debts !== undefined && !Array.isArray(value.debts)) {
    throw new Error("The ledger debt records are invalid.");
  }
  const debts = (value.debts || []).map(item => {
    if (
      !item || typeof item.id !== "string" || typeof item.name !== "string" ||
      typeof item.phone !== "string" || typeof item.note !== "string" ||
      !validMoney(item.amount) || !isValidDate(item.date) ||
      (item.dueDate && !isValidDate(item.dueDate)) || !Array.isArray(item.payments)
    ) throw new Error("The ledger contains an invalid debt.");
    const payments = item.payments.map(payment => {
      if (!payment || typeof payment.id !== "string" || !validMoney(payment.amount) || !isValidDate(payment.date)) {
        throw new Error("The ledger contains an invalid debt repayment.");
      }
      return { id: payment.id, amount: payment.amount, date: payment.date };
    });
    if (payments.reduce((sum, payment) => sum + payment.amount, 0) > item.amount + 0.01) {
      throw new Error("A debt's repayments exceed the original amount.");
    }
    return {
      id: item.id,
      name: item.name.slice(0, 100),
      phone: item.phone.slice(0, 30),
      amount: item.amount,
      date: item.date,
      dueDate: item.dueDate || "",
      note: item.note.slice(0, 180),
      payments
    };
  });

  const savings = value.savings.map(item => {
    if (
      !item || typeof item.id !== "string" || typeof item.name !== "string" ||
      !validMoney(item.balance, true) ||
      (item.goal !== null && item.goal !== undefined && !validMoney(item.goal, true))
    ) throw new Error("The ledger contains an invalid savings place.");
    return {
      id: item.id,
      name: item.name.slice(0, 80),
      balance: item.balance,
      goal: item.goal === null || item.goal === undefined ? null : item.goal
    };
  });

  return { currency: value.currency, transactions, loans, debts, savings };
}

function setMonthOptions() {
  const selectedMonth = monthFilter.value;
  const currentMonth = localDateString().slice(0, 7);
  const transactionMonths = ledger.transactions.map(transaction => transaction.date.slice(0, 7));
  const earliestMonth = transactionMonths.length ? transactionMonths.reduce((a, b) => a < b ? a : b) : currentMonth;
  const latestMonth = transactionMonths.reduce((latest, month) => month > latest ? month : latest, currentMonth);
  const months = new Set();
  for (let month = earliestMonth; month <= latestMonth;) {
    months.add(month);
    const [year, monthNumber] = month.split("-").map(Number);
    const next = new Date(year, monthNumber, 1);
    month = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}`;
  }
  const sorted = [...months].sort().reverse();
  monthFilter.replaceChildren();
  const allOption = document.createElement("option");
  allOption.value = "all";
  allOption.textContent = "All time";
  monthFilter.append(allOption);
  for (const month of sorted) {
    const option = document.createElement("option");
    option.value = month;
    option.textContent = new Date(`${month}-02T00:00:00`).toLocaleDateString(undefined, {
      month: "long",
      year: "numeric"
    });
    monthFilter.append(option);
  }
  if (selectedMonth === "all" || sorted.includes(selectedMonth)) {
    monthFilter.value = selectedMonth;
  } else {
    monthFilter.value = sorted[0] || "all";
  }
}

function activeTransactions(type = "") {
  const transactions = ledger.transactions
    .filter(item => monthFilter.value === "all" || item.date.startsWith(monthFilter.value))
    .filter(item => !type || item.type === type)
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  if (monthFilter.value !== "all" && (!type || type === "income" || type === "expense")) {
    const openingBalance = ledger.transactions
      .filter(item => item.date.slice(0, 7) < monthFilter.value)
      .reduce((balance, item) => balance + (item.type === "income" ? item.amount : -item.amount), 0);
    if (Math.abs(openingBalance) >= 0.005 && (!type || (openingBalance > 0 ? type === "income" : type === "expense"))) {
      transactions.push({
        id: `opening-balance-${monthFilter.value}`,
        description: "Opening balance from previous months",
        category: "Opening balance",
        note: "Carried forward automatically",
        type: openingBalance > 0 ? "income" : "expense",
        amount: Math.round(Math.abs(openingBalance) * 100) / 100,
        date: `${monthFilter.value}-01`,
        isOpeningBalance: true
      });
    }
  }
  return transactions.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
}

function element(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function createEmpty(message) {
  return element("p", "empty-state", message);
}

function renderSummary() {
  const monthTransactions = activeTransactions();
  const income = monthTransactions.filter(item => item.type === "income");
  const expenses = monthTransactions.filter(item => item.type === "expense");
  const incomeTotal = income.reduce((sum, item) => sum + item.amount, 0);
  const expenseTotal = expenses.reduce((sum, item) => sum + item.amount, 0);
  const outstanding = ledger.loans.reduce((total, loan) =>
    total + Math.max(0, loan.amount - loan.payments.reduce((sum, payment) => sum + payment.amount, 0)), 0);
  const savingsTotal = ledger.savings.reduce((total, pot) => total + pot.balance, 0);
  const period = monthFilter.value === "all"
    ? "all time"
    : new Date(`${monthFilter.value}-02T00:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" });

  document.querySelector("#period-title").textContent = `in ${period}`;
  document.querySelector("#income-total").textContent = formatAmount(incomeTotal);
  document.querySelector("#income-count").textContent = `${income.length} ${income.length === 1 ? "entry" : "entries"}`;
  document.querySelector("#expense-total").textContent = formatAmount(expenseTotal);
  document.querySelector("#expense-count").textContent = `${expenses.length} ${expenses.length === 1 ? "entry" : "entries"}`;
  document.querySelector("#balance-total").textContent = formatAmount(incomeTotal - expenseTotal);
  document.querySelector("#balance-detail").textContent =
    monthFilter.value === "all" ? "All recorded money in minus out" : "Includes opening balance";
  document.querySelector("#loans-total").textContent = formatAmount(outstanding);
  document.querySelector("#loans-count").textContent = `${ledger.loans.filter(loan =>
    loan.amount - loan.payments.reduce((sum, payment) => sum + payment.amount, 0) > 0.009).length} people`;
  document.querySelector("#savings-total").textContent = formatAmount(savingsTotal);
  document.querySelector("#savings-count").textContent = `${ledger.savings.length} ${ledger.savings.length === 1 ? "place" : "places"}`;
}

function renderBreakdown(targetId, type) {
  const target = document.querySelector(targetId);
  target.replaceChildren();
  const totals = new Map();
  for (const item of activeTransactions(type)) {
    totals.set(item.category, (totals.get(item.category) || 0) + item.amount);
  }
  const sorted = [...totals].sort((a, b) => b[1] - a[1]);
  const max = sorted[0]?.[1] || 0;
  if (!sorted.length) {
    target.append(createEmpty(type === "expense" ? "No costs recorded for this period." : "No income recorded for this period."));
    return;
  }
  for (const [name, amount] of sorted.slice(0, 6)) {
    const row = element("div", "breakdown-item");
    const top = element("div", "breakdown-top");
    top.append(element("span", "breakdown-name", name), element("span", "breakdown-amount", formatAmount(amount)));
    const track = element("div", "progress-track");
    const bar = element("div", "progress-bar");
    bar.style.width = `${Math.max(3, (amount / max) * 100)}%`;
    track.append(bar);
    row.append(top, track);
    target.append(row);
  }
}

function createEntryRow(transaction, compact = false) {
  const row = element("article", compact ? "latest-row" : "entry-row");
  const icon = element("span", `entry-symbol ${transaction.type}`, transaction.type === "income" ? "↙" : "▤");
  icon.setAttribute("aria-hidden", "true");
  const copy = element("div", "entry-copy");
  const description = element("p", "entry-description", transaction.description);
  const meta = element("p", "entry-meta", `${new Date(`${transaction.date}T00:00:00`).toLocaleDateString()} · ${transaction.category}${transaction.note ? ` · ${transaction.note}` : ""}`);
  copy.append(description, meta);
  const amount = element("span", `entry-amount ${transaction.type}`, `${transaction.type === "income" ? "+" : "−"}${formatAmount(transaction.amount)}`);
  row.append(icon, copy, amount);

  if (!compact && !transaction.isOpeningBalance && ledgerAccessRole !== "view_only") {
    const edit = element("button", "entry-delete", "✎");
    edit.type = "button";
    edit.dataset.action = "edit-transaction";
    edit.dataset.id = transaction.id;
    edit.setAttribute("aria-label", `Edit ${transaction.description}`);
    const remove = element("button", "entry-delete", "♲");
    remove.type = "button";
    remove.dataset.action = "delete-transaction";
    remove.dataset.id = transaction.id;
    remove.setAttribute("aria-label", `Delete ${transaction.description}`);
    row.append(edit, remove);
  }
  return row;
}

function renderEntries(targetId, transactions, message, compact = false) {
  const target = document.querySelector(targetId);
  target.replaceChildren();
  if (!transactions.length) {
    target.append(createEmpty(message));
    return;
  }
  for (const transaction of transactions) target.append(createEntryRow(transaction, compact));
}

function renderLoans() {
  const target = document.querySelector("#loan-list");
  target.replaceChildren();
  const openLoans = ledger.loans.filter(loan => loan.amount - loan.payments.reduce((sum, p) => sum + p.amount, 0) > 0.009);
  document.querySelector("#loan-summary-copy").textContent =
    `${formatAmount(openLoans.reduce((sum, loan) => sum + loan.amount - loan.payments.reduce((part, p) => part + p.amount, 0), 0))} outstanding from ${openLoans.length} ${openLoans.length === 1 ? "person" : "people"}.`;
  if (!ledger.loans.length) {
    target.append(createEmpty("No loans yet. Add a person who owes you money."));
    return;
  }

  for (const loan of [...ledger.loans].sort((a, b) => b.date.localeCompare(a.date))) {
    const paid = loan.payments.reduce((sum, payment) => sum + payment.amount, 0);
    const due = Math.max(0, loan.amount - paid);
    const card = element("article", "loan-card");
    const top = element("div", "loan-card-top");
    const person = element("div");
    person.append(element("h3", "loan-person", loan.name));
    if (loan.phone) {
      const phone = element("a", "loan-phone", loan.phone);
      phone.href = `tel:${loan.phone.replace(/[^\d+]/g, "")}`;
      person.append(phone);
    }
    const balance = element("div", "loan-balance");
    balance.append(element("span", "loan-balance-label", due > 0.009 ? "Still owes" : "Repaid"));
    balance.append(element("span", "loan-balance-value", formatAmount(due)));
    top.append(person, balance);
    const details = [`Lent ${new Date(`${loan.date}T00:00:00`).toLocaleDateString()} · ${formatAmount(loan.amount)}`];
    if (loan.dueDate) details.push(`due ${new Date(`${loan.dueDate}T00:00:00`).toLocaleDateString()}`);
    card.append(top, element("p", "loan-meta", details.join(" · ")));
    if (loan.note) card.append(element("p", "loan-note", `"${loan.note}"`));
    const progressTrack = element("div", "loan-progress");
    const progressBar = element("div", "progress-bar");
    progressBar.style.width = `${loan.amount ? Math.min(100, (paid / loan.amount) * 100) : 0}%`;
    progressTrack.append(progressBar);
    card.append(progressTrack);

    if (loan.phone) {
      const contactActions = element("div", "loan-actions");
      const call = element("a", "button button-small button-call", "☎ Call");
      call.href = `tel:${loan.phone.replace(/[^\d+]/g, "")}`;
      const digits = loan.phone.replace(/\D/g, "");
      const whatsapp = element("a", "button button-small button-whatsapp", "◉ WhatsApp");
      whatsapp.href = `https://wa.me/${digits}`;
      whatsapp.target = "_blank";
      whatsapp.rel = "noopener noreferrer";
      contactActions.append(call, whatsapp);
      card.append(contactActions);
    }

    const actions = element("div", "loan-actions");
    if (ledgerAccessRole !== "view_only" && due > 0.009) {
      const record = element("button", "button button-small button-soft", "Record paid back");
      record.type = "button";
      record.dataset.action = "repay-loan";
      record.dataset.id = loan.id;
      const fullyPaid = element("button", "button button-small button-soft", "Mark fully repaid");
      fullyPaid.type = "button";
      fullyPaid.dataset.action = "full-repay";
      fullyPaid.dataset.id = loan.id;
      actions.append(record, fullyPaid);
    }
    if (ledgerAccessRole !== "view_only") {
      const edit = element("button", "button button-small button-soft", "Edit");
      edit.type = "button";
      edit.dataset.action = "edit-loan";
      edit.dataset.id = loan.id;
      const remove = element("button", "button button-small button-soft", "Delete");
      remove.type = "button";
      remove.dataset.action = "delete-loan";
      remove.dataset.id = loan.id;
      actions.append(edit, remove);
    }
    if (actions.childElementCount) card.append(actions);

    if (loan.payments.length) {
      const repayment = [...loan.payments].sort((a, b) => b.date.localeCompare(a.date))[0];
      card.append(element("p", "loan-repayment-row", `Last repayment · ${new Date(`${repayment.date}T00:00:00`).toLocaleDateString()} · ${formatAmount(repayment.amount)}`));
    }
    target.append(card);
  }
}

function upsertLoanTransaction(id, transaction) {
  const transactionId = id || newId();
  const item = {
    id: transactionId,
    ...transaction,
    amount: Math.round(transaction.amount * 100) / 100
  };
  const index = ledger.transactions.findIndex(entry => entry.id === transactionId);
  if (index >= 0) ledger.transactions[index] = item;
  else ledger.transactions.push(item);
  return transactionId;
}

function syncLoanFundingTransactions(loan) {
  if (loan.fundingType === "other") {
    loan.fundingIncomeTransactionId = upsertLoanTransaction(loan.fundingIncomeTransactionId, {
      description: `Loan funds received from ${loan.fundingSource}`,
      category: "Loan funding",
      note: `Funding for loan to ${loan.name}`,
      type: "income",
      amount: loan.amount,
      date: loan.date
    });
  } else {
    if (loan.fundingIncomeTransactionId) {
      ledger.transactions = ledger.transactions.filter(item => item.id !== loan.fundingIncomeTransactionId);
    }
    loan.fundingIncomeTransactionId = "";
  }

  loan.fundingExpenseTransactionId = upsertLoanTransaction(loan.fundingExpenseTransactionId, {
    description: `Loan to ${loan.name}`,
    category: "Loan disbursement",
    note: `Funded from ${loan.fundingType === "other" ? loan.fundingSource : "my account"}`,
    type: "expense",
    amount: loan.amount,
    date: loan.date
  });
}

function addLoanRepaymentTransaction(loan, payment) {
  payment.transactionId = upsertLoanTransaction(payment.transactionId, {
    description: `Loan repayment from ${loan.name}`,
    category: "Loan repayment",
    note: `Received from ${loan.name}`,
    type: "income",
    amount: payment.amount,
    date: payment.date
  });
}

function removeLoanTransactions(loan) {
  const transactionIds = new Set([
    loan.fundingIncomeTransactionId,
    loan.fundingExpenseTransactionId,
    ...loan.payments.map(payment => payment.transactionId)
  ].filter(Boolean));
  ledger.transactions = ledger.transactions.filter(item => !transactionIds.has(item.id));
}

function renderDebts() {
  const target = document.querySelector("#debt-list");
  target.replaceChildren();
  const openDebts = ledger.debts.filter(debt =>
    debt.amount - debt.payments.reduce((sum, payment) => sum + payment.amount, 0) > 0.009);
  const outstanding = openDebts.reduce((sum, debt) =>
    sum + debt.amount - debt.payments.reduce((part, payment) => part + payment.amount, 0), 0);
  document.querySelector("#debt-summary-copy").textContent =
    `${formatAmount(outstanding)} outstanding to ${openDebts.length} ${openDebts.length === 1 ? "person" : "people"}.`;
  if (!ledger.debts.length) {
    target.append(createEmpty("No amounts owed yet. Add money someone lent or entrusted to you."));
    return;
  }

  for (const debt of [...ledger.debts].sort((a, b) => b.date.localeCompare(a.date))) {
    const paid = debt.payments.reduce((sum, payment) => sum + payment.amount, 0);
    const due = Math.max(0, debt.amount - paid);
    const card = element("article", "loan-card");
    const top = element("div", "loan-card-top");
    const person = element("div");
    person.append(element("h3", "loan-person", debt.name));
    if (debt.phone) {
      const phone = element("a", "loan-phone", debt.phone);
      phone.href = `tel:${debt.phone.replace(/[^\d+]/g, "")}`;
      person.append(phone);
    }
    const balance = element("div", "loan-balance");
    balance.append(element("span", "loan-balance-label", due > 0.009 ? "I still owe" : "Paid"));
    balance.append(element("span", "loan-balance-value", formatAmount(due)));
    top.append(person, balance);
    const details = [`Received ${new Date(`${debt.date}T00:00:00`).toLocaleDateString()} · ${formatAmount(debt.amount)}`];
    if (debt.dueDate) details.push(`due ${new Date(`${debt.dueDate}T00:00:00`).toLocaleDateString()}`);
    card.append(top, element("p", "loan-meta", details.join(" · ")));
    if (debt.note) card.append(element("p", "loan-note", `"${debt.note}"`));
    const progressTrack = element("div", "loan-progress");
    const progressBar = element("div", "progress-bar");
    progressBar.style.width = `${debt.amount ? Math.min(100, (paid / debt.amount) * 100) : 0}%`;
    progressTrack.append(progressBar);
    card.append(progressTrack);

    const actions = element("div", "loan-actions");
    if (ledgerAccessRole !== "view_only" && due > 0.009) {
      const record = element("button", "button button-small button-soft", "Record payment");
      record.type = "button";
      record.dataset.action = "repay-debt";
      record.dataset.id = debt.id;
      const fullyPaid = element("button", "button button-small button-soft", "Mark fully paid");
      fullyPaid.type = "button";
      fullyPaid.dataset.action = "full-repay-debt";
      fullyPaid.dataset.id = debt.id;
      actions.append(record, fullyPaid);
    }
    if (ledgerAccessRole !== "view_only") {
      const edit = element("button", "button button-small button-soft", "Edit");
      edit.type = "button";
      edit.dataset.action = "edit-debt";
      edit.dataset.id = debt.id;
      const remove = element("button", "button button-small button-soft", "Delete");
      remove.type = "button";
      remove.dataset.action = "delete-debt";
      remove.dataset.id = debt.id;
      actions.append(edit, remove);
    }
    if (actions.childElementCount) card.append(actions);
    const lastPayment = [...debt.payments].sort((a, b) => b.date.localeCompare(a.date))[0];
    if (lastPayment) {
      card.append(element("p", "loan-repayment-row", `Last payment · ${new Date(`${lastPayment.date}T00:00:00`).toLocaleDateString()} · ${formatAmount(lastPayment.amount)}`));
    }
    target.append(card);
  }
}

function renderSavings() {
  const target = document.querySelector("#savings-list");
  target.replaceChildren();
  if (!ledger.savings.length) {
    target.append(createEmpty("No savings places yet. Add a fund or savings goal to start tracking."));
    return;
  }
  for (const pot of ledger.savings) {
    const card = element("article", "savings-card");
    const top = element("div", "savings-card-top");
    top.append(element("h3", "savings-name", pot.name), element("span", "savings-balance", formatAmount(pot.balance)));
    card.append(top);
    if (pot.goal && pot.goal > 0) {
      card.append(element("p", "savings-meta", `${formatAmount(pot.balance)} saved of ${formatAmount(pot.goal)} goal`));
      const track = element("div", "savings-progress");
      const bar = element("div", "progress-bar");
      bar.style.width = `${Math.min(100, (pot.balance / pot.goal) * 100)}%`;
      track.append(bar);
      card.append(track);
    } else {
      card.append(element("p", "savings-meta", "No target set"));
    }
    if (ledgerAccessRole !== "view_only") {
      const actions = element("div", "savings-actions");
      for (const [action, label] of [["deposit", "+ Add money"], ["withdraw", "− Take out"], ["edit-savings", "Edit"], ["delete-savings", "Delete"]]) {
        const button = element("button", "button button-small button-soft", label);
        button.type = "button";
        button.dataset.action = action;
        button.dataset.id = pot.id;
        actions.append(button);
      }
      card.append(actions);
    }
    target.append(card);
  }
}

function render() {
  if (!app || app.hidden) return;
  setMonthOptions();
  renderSummary();
  renderBreakdown("#expense-breakdown", "expense");
  renderBreakdown("#income-breakdown", "income");
  renderEntries("#latest-entries", activeTransactions().slice(0, 6), "No entries recorded for this period.", true);
  renderEntries("#income-list", activeTransactions("income"), "No income recorded for this period.");
  renderEntries("#costs-list", activeTransactions("expense"), "No costs recorded for this period.");
  renderLoans();
  renderDebts();
  renderSavings();
  currencyInput.value = ledger.currency;
}

function setActiveView(viewName) {
  const views = ["overview", "income", "costs", "loans", "debts", "savings"];
  if (!views.includes(viewName)) return;
  activeView = viewName;
  document.querySelectorAll(".tab").forEach(tab => {
    const selected = tab.dataset.view === activeView;
    tab.classList.toggle("active", selected);
    if (selected) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  });
  document.querySelectorAll(".view").forEach(view => view.classList.toggle("active", view.id === `view-${activeView}`));
}

function setCategoryOptions(type, selected = "") {
  transactionTypeInput.value = type;
  transactionCategory.replaceChildren();
  for (const category of CATEGORIES[type]) {
    const option = document.createElement("option");
    option.value = category;
    option.textContent = category;
    transactionCategory.append(option);
  }
  if (selected && !CATEGORIES[type].includes(selected)) {
    const option = document.createElement("option");
    option.value = selected;
    option.textContent = selected;
    transactionCategory.append(option);
  }
  transactionCategory.value = selected && [...transactionCategory.options].some(option => option.value === selected)
    ? selected
    : CATEGORIES[type][0];
}

function openTransactionForm(type, transaction = null) {
  transactionForm.reset();
  transactionMessage.textContent = "";
  transactionIdInput.value = transaction?.id || "";
  setCategoryOptions(type, transaction?.category || "");
  descriptionInput.value = transaction?.description || "";
  amountInput.value = transaction ? String(transaction.amount) : "";
  dateInput.value = transaction?.date || localDateString();
  noteInput.value = transaction?.note || "";
  document.querySelector("#transaction-title").textContent =
    `${transaction ? "Edit" : "Add"} ${type === "income" ? "money in" : "a cost"}`;
  document.querySelector("#save-transaction").textContent = transaction ? "Save changes" : "Save entry";
  transactionDialog.showModal();
  descriptionInput.focus();
}

function showAuthScreen(message = "") {
  clearTimeout(accessExpiryTimer);
  session = null;
  subscription = null;
  isOwnerAccount = false;
  hasPendingExemptionRequest = false;
  revision = 0;
  ledger = emptyLedger();
  app.hidden = true;
  billingScreen.hidden = true;
  ownerDashboard.hidden = true;
  authScreen.hidden = false;
  authPassword.value = "";
  document.querySelector("#reload-button").hidden = true;
  setMessage(authMessage, message);
}

async function loadPersonalRecord() {
  const { data, error } = await client
    .from("customer_ledgers")
    .select("user_id, revision, ledger_data, updated_at")
    .eq("user_id", session.user.id)
    .maybeSingle();
  if (error) throw error;
  return data;
}

function scheduleAccessExpiry() {
  clearTimeout(accessExpiryTimer);
  if (subscription?.is_owner || (hasCurrentExemption(subscription) && !subscription.exemption_ends_at)) return;
  const expiry = hasCurrentExemption(subscription)
    ? Date.parse(subscription.exemption_ends_at)
    : subscription?.status === "active"
      ? Date.parse(subscription.current_period_end)
      : Date.parse(subscription?.trial_ends_at);
  if (!Number.isFinite(expiry)) return;
  const delay = Math.min(Math.max(0, expiry - Date.now()), 2147483647);
  accessExpiryTimer = setTimeout(verifyAccessAfterExpiry, delay);
}

async function verifyAccessAfterExpiry() {
  if (!session?.user) return;
  try {
    subscription = await loadSubscription();
    if (hasCurrentAccess(subscription)) scheduleAccessExpiry();
    else showBillingScreen(subscription);
  } catch (error) {
    setSyncStatus(`Could not verify your subscription: ${error.message}`, true);
    accessExpiryTimer = setTimeout(verifyAccessAfterExpiry, 60000);
  }
}

function hasCurrentAccess(account) {
  if (account?.is_owner) return true;
  if (hasCurrentExemption(account)) return true;
  return account?.status === "active"
    ? Date.parse(account.current_period_end) > Date.now()
    : account?.status === "trialing" && Date.parse(account.trial_ends_at) > Date.now();
}

function hasCurrentExemption(account) {
  return account?.is_exempt === true
    && (!account.exemption_ends_at || Date.parse(account.exemption_ends_at) > Date.now());
}

async function loadSubscription() {
  const { data, error } = await client
    .from("customer_subscriptions")
    .select("status, plan, trial_ends_at, current_period_end, is_exempt, exemption_ends_at")
    .eq("user_id", session.user.id)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Your account subscription could not be found. Contact support.");
  return { ...data, is_owner: isOwnerAccount };
}

function showBillingScreen(account) {
  clearTimeout(accessExpiryTimer);
  subscription = account;
  app.hidden = true;
  authScreen.hidden = true;
  billingScreen.hidden = false;
  const trialing = account.status === "trialing" && hasCurrentAccess(account);
  document.querySelector("#billing-title").textContent = "Choose a plan";
  document.querySelector("#billing-description").textContent = trialing
    ? `Your free trial is active until ${new Date(account.trial_ends_at).toLocaleDateString()}. Select a plan to pay when ready.`
    : "Your 7-day free trial has ended. Choose a plan to continue using your ledger.";
  document.querySelector("#request-exemption-billing").hidden = isOwnerAccount;
  void loadExemptionStatus().catch(error => {
    document.querySelector("#billing-exemption-status").textContent = `Could not load exemption request status: ${error.message}`;
  });
  setMessage(billingMessage, "");
}

async function loadExemptionStatus() {
  const { data, error } = await client.rpc("get_customer_exemption_status");
  if (error) throw error;
  hasPendingExemptionRequest = data?.request_status === "pending";
  const requestButton = document.querySelector("#request-exemption-button");
  const billingRequestButton = document.querySelector("#request-exemption-billing");
  for (const button of [requestButton, billingRequestButton]) {
    button.disabled = hasPendingExemptionRequest;
    button.title = hasPendingExemptionRequest ? "Your request is awaiting the owner's decision." : "";
  }
  const statusText = data?.request_status === "pending"
    ? "Your exemption request is awaiting the owner's decision."
    : data?.request_status === "approved"
      ? `Your exemption was approved${data.exemption_ends_at ? ` until ${new Date(data.exemption_ends_at).toLocaleDateString()}` : " with no end date"}.`
      : data?.request_status === "declined"
        ? "Your latest exemption request was declined. You may submit another request."
        : "";
  exemptionRequestStatus.textContent = statusText;
  const billingStatus = document.querySelector("#billing-exemption-status");
  if (billingStatus) billingStatus.textContent = statusText;
}

async function loadOwnerDashboard() {
  if (!isOwnerAccount) return;
  const { data, error } = await client.rpc("get_customer_owner_dashboard");
  if (error) throw error;
  document.querySelector("#owner-total-users").textContent = String(data.total_users ?? 0);
  document.querySelector("#owner-logged-in-users").textContent = String(data.logged_in_users ?? 0);
  document.querySelector("#owner-total-requests").textContent = String(data.total_requests ?? 0);
  document.querySelector("#owner-pending-requests").textContent = String(data.pending_requests_count ?? 0);
  const list = document.querySelector("#owner-request-list");
  list.replaceChildren();
  const requests = Array.isArray(data.pending_requests) ? data.pending_requests : [];
  if (!requests.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "There are no pending exemption requests.";
    list.append(empty);
    return;
  }
  for (const request of requests) {
    const card = document.createElement("article");
    card.className = "owner-request";
    const heading = document.createElement("h4");
    heading.textContent = `${request.first_name} ${request.last_name} (@${request.username})`;
    const email = document.createElement("p");
    email.textContent = request.email;
    const reason = document.createElement("p");
    reason.className = "owner-request-reason";
    reason.textContent = request.reason;
    const requestedAt = document.createElement("p");
    requestedAt.className = "owner-request-date";
    requestedAt.textContent = `Requested ${new Date(request.requested_at).toLocaleString()}`;
    const endDateLabel = document.createElement("label");
    endDateLabel.className = "field owner-exemption-date";
    const endDateText = document.createElement("span");
    endDateText.textContent = "Exemption end date (optional; leave blank for no end date)";
    const endDateInput = document.createElement("input");
    endDateInput.type = "date";
    endDateInput.min = localDateString();
    endDateLabel.append(endDateText, endDateInput);
    const actions = document.createElement("div");
    actions.className = "form-actions";
    const approveButton = document.createElement("button");
    approveButton.className = "button button-primary";
    approveButton.type = "button";
    approveButton.textContent = "Approve";
    const declineButton = document.createElement("button");
    declineButton.className = "button button-quiet";
    declineButton.type = "button";
    declineButton.textContent = "Decline";
    approveButton.addEventListener("click", () => decideExemptionRequest(request.id, true, endDateInput.value));
    declineButton.addEventListener("click", () => decideExemptionRequest(request.id, false, ""));
    actions.append(approveButton, declineButton);
    card.append(heading, email, reason, requestedAt, endDateLabel, actions);
    list.append(card);
  }
}

async function decideExemptionRequest(requestId, approved, endDate) {
  setMessage(ownerDashboardMessage, approved ? "Approving exemption…" : "Declining request…");
  try {
    const exemptionEndsAt = approved && endDate
      ? new Date(`${endDate}T23:59:59`).toISOString()
      : null;
    const { error } = await client.rpc("decide_customer_exemption_request", {
      p_request_id: requestId,
      p_approved: approved,
      p_exemption_ends_at: exemptionEndsAt
    });
    if (error) throw error;
    await loadOwnerDashboard();
    setMessage(ownerDashboardMessage, approved ? "Exemption approved." : "Request declined.", true);
  } catch (error) {
    setMessage(ownerDashboardMessage, `Could not update request: ${error.message}`);
  }
}

async function loadPersonalLedger() {
  const row = await loadPersonalRecord();
  revision = Number(row?.revision || 0);
  ledger = row ? validateLedger(row.ledger_data) : emptyLedger();
}

async function activateSession(nextSession) {
  if (!nextSession?.user || passwordRecoveryActive) return;
  if (activationPromise) return activationPromise;
  if (session?.user?.id === nextSession.user.id) return;
  session = nextSession;
  authScreen.hidden = true;
  activationPromise = (async () => {
    try {
      const { error: activityError } = await client.rpc("record_customer_login_activity");
      if (activityError) throw activityError;
      const { data: ownerStatus, error: ownerError } = await client.rpc("is_customer_ledger_owner");
      if (ownerError) throw ownerError;
      isOwnerAccount = ownerStatus === true;
      subscription = await loadSubscription();
      if (!hasCurrentAccess(subscription)) {
        showBillingScreen(subscription);
        return;
      }
      scheduleAccessExpiry();
      await loadPersonalLedger();
      const firstName = nextSession.user.user_metadata?.first_name;
      document.querySelector("#greeting").textContent = `Good to see you${firstName ? `, ${firstName}` : ""}.`;
      const trialStatus = document.querySelector("#trial-status");
      if (trialStatus) {
        const remaining = Math.max(0, Math.ceil((Date.parse(subscription.trial_ends_at) - Date.now()) / 86400000));
        trialStatus.textContent = isOwnerAccount
          ? "Owner account — subscription exempt"
          : hasCurrentExemption(subscription)
            ? `Subscription exempt${subscription.exemption_ends_at ? ` until ${new Date(subscription.exemption_ends_at).toLocaleDateString()}` : ""}`
            : subscription.status === "trialing"
              ? `${remaining} day${remaining === 1 ? "" : "s"} left in your free trial`
              : "Subscription active";
      }
      showDashboard();
      try {
        await loadExemptionStatus();
      } catch (error) {
        exemptionRequestStatus.textContent = `Could not load exemption request status: ${error.message}`;
      }
      if (isOwnerAccount) {
        try {
          await loadOwnerDashboard();
        } catch (error) {
          setMessage(ownerDashboardMessage, `Could not load owner dashboard: ${error.message}`);
        }
      }
    } catch (error) {
      showAuthScreen(`Could not open your account: ${error.message}`);
    } finally {
      activationPromise = null;
    }
  })();
  return activationPromise;
}

function openEntry(type) {
  openTransactionForm(type);
}

function initializeRealtime() {
  setSyncStatus("Your personal ledger is connected.");
}

function showDashboard() {
  authScreen.hidden = true;
  billingScreen.hidden = true;
  app.hidden = false;
  ownerDashboard.hidden = !isOwnerAccount;
  document.querySelector("#request-exemption-button").hidden = isOwnerAccount;
  document.querySelector("#reload-button").hidden = true;
  currencyInput.value = ledger.currency;
  render();
  initializeRealtime();
}

async function savePersonalLedger(snapshot) {
  if (!session?.user) throw new Error("Sign in before saving.");
  if (!hasCurrentAccess(subscription)) throw new Error("Your trial or subscription has ended. Choose a plan to continue.");
  const { data, error } = await client.rpc("save_customer_ledger", {
    p_expected_revision: revision,
    p_ledger_data: snapshot
  });
  if (error) throw error;
  revision = Number(data);
  setSyncStatus("Your changes are saved.");
}

function persist() {
  const snapshot = JSON.parse(JSON.stringify(ledger));
  const pendingSave = saveQueue.catch(() => {}).then(() => savePersonalLedger(snapshot));
  saveQueue = pendingSave;
  pendingSave.catch(error => {
    if (error.code === "40001" || /ledger changed in another session/i.test(error.message)) {
      document.querySelector("#reload-button").hidden = false;
    }
    setSyncStatus(`Could not save: ${error.message}`, true);
  });
  return pendingSave;
}

function setAuthMode(mode) {
  authAction = mode;
  const signup = mode === "signup";
  const reset = mode === "reset";
  const newPassword = mode === "newpassword";
  const identityField = authEmail.closest(".field");
  for (const [id, inputId] of [
    ["first-name-field", "first-name"],
    ["last-name-field", "last-name"],
    ["username-field", "auth-username"],
    ["signup-email-field", "signup-email"]
  ]) {
    document.querySelector(`#${id}`).hidden = !signup;
    document.querySelector(`#${inputId}`).required = signup;
  }
  identityField.hidden = signup || newPassword;
  authEmail.required = !signup && !newPassword;
  document.querySelector("#auth-password-field").hidden = reset;
  authPassword.required = !reset;
  authPassword.minLength = signup || newPassword ? 10 : 1;
  authPassword.autocomplete = newPassword ? "new-password" : "current-password";
  authEmail.type = reset ? "email" : "text";
  document.querySelector("#auth-identity-label").textContent = reset ? "Email" : "Username";
  document.querySelector("#auth-title").textContent = ({
    signup: "Create your account",
    reset: "Reset your password",
    newpassword: "Set a new password",
    signin: "Welcome back"
  })[mode];
  document.querySelector("#auth-description").textContent = signup
    ? "Create your own private ledger. Your 7-day free trial starts when you register."
    : reset
      ? "Enter the email address on your account and we will send a password reset link."
      : newPassword
        ? "Choose a new password for your account."
        : "Sign in with your username and password to open your private ledger.";
  document.querySelector("#auth-submit").textContent = ({
    signup: "Create account",
    reset: "Send reset link",
    newpassword: "Update password",
    signin: "Sign in"
  })[mode];
  document.querySelector("#reset-password").hidden = signup || reset || newPassword;
  document.querySelector("#auth-toggle").hidden = newPassword;
  document.querySelector("#auth-toggle").textContent = signup
    ? "Already have an account? Sign in"
    : reset
      ? "Back to sign in"
      : "Create an account";
}

document.querySelector("#reset-password").addEventListener("click", () => {
  setAuthMode("reset");
  setMessage(authMessage, "");
  authEmail.value = "";
  authEmail.focus();
});

document.querySelector("#auth-toggle").addEventListener("click", () => {
  setAuthMode(authAction === "signup" || authAction === "reset" ? "signin" : "signup");
  setMessage(authMessage, "");
});

authForm.addEventListener("submit", async event => {
  event.preventDefault();
  setMessage(authMessage, "");
  const button = document.querySelector("#auth-submit");
  button.disabled = true;
  try {
    if (!client) throw new Error("Supabase could not load. Check your internet connection and reload.");
    if (authAction === "reset") {
      const { error } = await client.auth.resetPasswordForEmail(authEmail.value.trim(), {
        redirectTo: window.location.href.split("#")[0]
      });
      if (error) throw error;
      setMessage(authMessage, "If an account exists for that email, a password reset link has been sent.", true);
      return;
    }
    if (authAction === "newpassword") {
      const { error } = await client.auth.updateUser({ password: authPassword.value });
      if (error) throw error;
      const { error: signOutError } = await client.auth.signOut();
      if (signOutError) throw signOutError;
      passwordRecoveryActive = false;
      setAuthMode("signin");
      setMessage(authMessage, "Your password was updated. Sign in with your new password.", true);
      return;
    }
    if (authAction === "signup") {
      const username = document.querySelector("#auth-username").value.trim().toLowerCase();
      const firstName = document.querySelector("#first-name").value.trim();
      const lastName = document.querySelector("#last-name").value.trim();
      if (!firstName || !lastName) throw new Error("Enter your first name and surname.");
      if (!/^[a-z0-9._-]{3,30}$/.test(username)) {
        throw new Error("Username must be 3–30 characters using letters, numbers, dots, underscores or hyphens.");
      }
      if (authPassword.value.length < 10) throw new Error("Use a password with at least 10 characters.");
      const { data, error } = await client.auth.signUp({
        email: signupEmail.value.trim(),
        password: authPassword.value,
        options: {
          emailRedirectTo: window.location.href.split("#")[0],
          data: { first_name: firstName, last_name: lastName, username }
        }
      });
      if (error) throw error;
      if (data.session) {
        await activateSession(data.session);
      } else {
        setAuthMode("signin");
        setMessage(authMessage, "Check your email to confirm your account, then sign in with your username.", true);
      }
      return;
    }
    const { data, error } = await client.functions.invoke("username-login", {
      body: { username: authEmail.value.trim().toLowerCase(), password: authPassword.value }
    });
    if (error) throw error;
    if (!data?.access_token || !data?.refresh_token) throw new Error("Sign-in failed. Check your username and password.");
    const { data: sessionData, error: sessionError } = await client.auth.setSession({
      access_token: data.access_token,
      refresh_token: data.refresh_token
    });
    if (sessionError) throw sessionError;
    await activateSession(sessionData.session);
  } catch (error) {
    setMessage(authMessage, error.message || "Sign-in failed.");
  } finally {
    button.disabled = false;
  }
});

document.querySelectorAll(".tab").forEach(button => {
  button.addEventListener("click", () => setActiveView(button.dataset.view));
});

document.querySelectorAll("[data-open-view]").forEach(button => {
  button.addEventListener("click", () => setActiveView(button.dataset.openView));
});

document.querySelector("#loans-summary").addEventListener("click", () => setActiveView("loans"));
document.querySelector("#loans-summary").addEventListener("keydown", event => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    setActiveView("loans");
  }
});
document.querySelector("#savings-summary").addEventListener("click", () => setActiveView("savings"));
document.querySelector("#savings-summary").addEventListener("keydown", event => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    setActiveView("savings");
  }
});

document.querySelectorAll("[data-add-type]").forEach(button => {
  button.addEventListener("click", () => openEntry(button.dataset.addType));
});

monthFilter.addEventListener("change", render);

transactionForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (ledgerAccessRole === "view_only") return;
  setMessage(transactionMessage, "");
  const amount = Number(amountInput.value);
  if (!validMoney(amount) || !isValidDate(dateInput.value) || !descriptionInput.value.trim()) {
    setMessage(transactionMessage, "Enter a description, a positive amount, and a valid date.");
    return;
  }
  const id = transactionIdInput.value;
  const item = {
    id: id || newId(),
    type: transactionTypeInput.value,
    description: descriptionInput.value.trim(),
    amount: Math.round(amount * 100) / 100,
    date: dateInput.value,
    category: transactionCategory.value,
    note: noteInput.value.trim()
  };
  const index = ledger.transactions.findIndex(transaction => transaction.id === id);
  if (index >= 0) ledger.transactions[index] = item;
  else ledger.transactions.push(item);
  render();
  try {
    await persist();
    transactionDialog.close();
  } catch {
    setMessage(transactionMessage, "This change was not synced. Reload the latest data before trying again.");
  }
});

document.querySelector("#add-loan").addEventListener("click", () => {
  loanForm.reset();
  document.querySelector("#loan-id").value = "";
  document.querySelector("#loan-form-title").textContent = "Add a loan";
  document.querySelector("#loan-date").value = localDateString();
  document.querySelector("#loan-funding-type").value = "";
  document.querySelector("#loan-funding-source-field").hidden = true;
  document.querySelector("#loan-funding-source").required = false;
  setMessage(loanMessage, "");
  loanDialog.showModal();
});

document.querySelector("#loan-funding-type").addEventListener("change", event => {
  const sourceField = document.querySelector("#loan-funding-source-field");
  const sourceInput = document.querySelector("#loan-funding-source");
  const usesOtherSource = event.target.value === "other";
  sourceField.hidden = !usesOtherSource;
  sourceInput.required = usesOtherSource;
  if (!usesOtherSource) sourceInput.value = "";
});

loanForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (ledgerAccessRole === "view_only") return;
  const amount = Number(document.querySelector("#loan-amount").value);
  const date = document.querySelector("#loan-date").value;
  const dueDate = document.querySelector("#loan-due").value;
  const id = document.querySelector("#loan-id").value;
  const fundingType = document.querySelector("#loan-funding-type").value;
  const fundingSource = document.querySelector("#loan-funding-source").value.trim();
  if (!validMoney(amount) || !isValidDate(date) || (dueDate && !isValidDate(dueDate))) {
    setMessage(loanMessage, "Enter a valid loan amount and date.");
    return;
  }
  if (!["account", "other"].includes(fundingType) || (fundingType === "other" && !fundingSource)) {
    setMessage(loanMessage, "Choose where the loan money comes from and enter the source name.");
    return;
  }
  const existing = ledger.loans.find(loan => loan.id === id);
  const paid = existing?.payments.reduce((sum, payment) => sum + payment.amount, 0) || 0;
  if (amount < paid) {
    setMessage(loanMessage, "The original loan amount cannot be less than the repayments already recorded.");
    return;
  }
  const loan = {
    id: id || newId(),
    name: document.querySelector("#borrower-name").value.trim(),
    phone: document.querySelector("#borrower-phone").value.trim(),
    amount: Math.round(amount * 100) / 100,
    date,
    dueDate,
    note: document.querySelector("#loan-note").value.trim(),
    fundingType,
    fundingSource: fundingType === "other" ? fundingSource : "",
    fundingIncomeTransactionId: existing?.fundingIncomeTransactionId || "",
    fundingExpenseTransactionId: existing?.fundingExpenseTransactionId || "",
    payments: existing?.payments || []
  };
  if (!loan.name) {
    setMessage(loanMessage, "Enter the person's name.");
    return;
  }
  if (existing) ledger.loans = ledger.loans.map(item => item.id === id ? loan : item);
  else ledger.loans.push(loan);
  syncLoanFundingTransactions(loan);
  render();
  try {
    await persist();
    loanDialog.close();
  } catch {
    setMessage(loanMessage, "This change was not synced. Reload the latest data before trying again.");
  }
});

function openLoanEditor(id) {
  const loan = ledger.loans.find(item => item.id === id);
  if (!loan) return;
  document.querySelector("#loan-id").value = loan.id;
  document.querySelector("#loan-form-title").textContent = "Edit loan";
  document.querySelector("#borrower-name").value = loan.name;
  document.querySelector("#borrower-phone").value = loan.phone;
  document.querySelector("#loan-amount").value = String(loan.amount);
  document.querySelector("#loan-date").value = loan.date;
  document.querySelector("#loan-due").value = loan.dueDate;
  document.querySelector("#loan-note").value = loan.note;
  document.querySelector("#loan-funding-type").value = loan.fundingType || "";
  document.querySelector("#loan-funding-source").value = loan.fundingSource || "";
  const usesOtherSource = loan.fundingType === "other";
  document.querySelector("#loan-funding-source-field").hidden = !usesOtherSource;
  document.querySelector("#loan-funding-source").required = usesOtherSource;
  setMessage(loanMessage, "");
  loanDialog.showModal();
}

function openRepaymentForm(id) {
  const loan = ledger.loans.find(item => item.id === id);
  if (!loan) return;
  const paid = loan.payments.reduce((sum, payment) => sum + payment.amount, 0);
  const due = Math.max(0, loan.amount - paid);
  document.querySelector("#repayment-loan-id").value = id;
  document.querySelector("#repayment-description").textContent = `${loan.name} still owes ${formatAmount(due)}.`;
  document.querySelector("#repayment-amount").value = "";
  document.querySelector("#repayment-amount").max = String(due);
  document.querySelector("#repayment-date").value = localDateString();
  setMessage(document.querySelector("#repayment-message"), "");
  document.querySelector("#repayment-dialog").showModal();
}

document.querySelector("#repayment-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (ledgerAccessRole === "view_only") return;
  const id = document.querySelector("#repayment-loan-id").value;
  const loan = ledger.loans.find(item => item.id === id);
  const amount = Number(document.querySelector("#repayment-amount").value);
  const date = document.querySelector("#repayment-date").value;
  if (!loan || !validMoney(amount) || !isValidDate(date)) {
    setMessage(document.querySelector("#repayment-message"), "Enter a valid repayment amount and date.");
    return;
  }
  const paid = loan.payments.reduce((sum, payment) => sum + payment.amount, 0);
  const remaining = loan.amount - paid;
  if (amount > remaining + 0.001) {
    setMessage(document.querySelector("#repayment-message"), `The amount cannot exceed the remaining ${formatAmount(remaining)}.`);
    return;
  }
  const payment = { id: newId(), amount: Math.round(amount * 100) / 100, date };
  addLoanRepaymentTransaction(loan, payment);
  loan.payments.push(payment);
  render();
  try {
    await persist();
    document.querySelector("#repayment-dialog").close();
  } catch {
    setMessage(document.querySelector("#repayment-message"), "This repayment was not synced. Reload the latest data before trying again.");
  }
});

async function markLoanRepaid(id) {
  if (ledgerAccessRole === "view_only") return;
  const loan = ledger.loans.find(item => item.id === id);
  if (!loan) return;
  const paid = loan.payments.reduce((sum, payment) => sum + payment.amount, 0);
  const remaining = Math.max(0, loan.amount - paid);
  if (!remaining || !confirm(`Mark ${loan.name}'s remaining ${formatAmount(remaining)} as repaid?`)) return;
  const payment = { id: newId(), amount: Math.round(remaining * 100) / 100, date: localDateString() };
  addLoanRepaymentTransaction(loan, payment);
  loan.payments.push(payment);
  render();
  try {
    await persist();
  } catch {
    setSyncStatus("Repayment not synced. Reload the latest data before continuing.", true);
  }
}

document.querySelector("#loan-list").addEventListener("click", async event => {
  if (ledgerAccessRole === "view_only") return;
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const { action, id } = button.dataset;
  if (action === "repay-loan") return openRepaymentForm(id);
  if (action === "full-repay") return markLoanRepaid(id);
  if (action === "edit-loan") return openLoanEditor(id);
  const loan = ledger.loans.find(item => item.id === id);
  if (!loan || !confirm(`Delete the loan for ${loan.name}, its repayment history, and linked balance entries?`)) return;
  removeLoanTransactions(loan);
  ledger.loans = ledger.loans.filter(item => item.id !== id);
  render();
  try {
    await persist();
  } catch {
    setSyncStatus("Loan deletion not synced. Reload the latest data before continuing.", true);
  }
});

document.querySelector("#add-debt").addEventListener("click", () => {
  debtForm.reset();
  document.querySelector("#debt-id").value = "";
  document.querySelector("#debt-form-title").textContent = "Add an amount I owe";
  document.querySelector("#debt-date").value = localDateString();
  setMessage(debtMessage, "");
  debtDialog.showModal();
});

debtForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (ledgerAccessRole === "view_only") return;
  const amount = Number(document.querySelector("#debt-amount").value);
  const date = document.querySelector("#debt-date").value;
  const dueDate = document.querySelector("#debt-due").value;
  const id = document.querySelector("#debt-id").value;
  if (!validMoney(amount) || !isValidDate(date) || (dueDate && !isValidDate(dueDate))) {
    setMessage(debtMessage, "Enter a valid amount and date.");
    return;
  }
  const existing = ledger.debts.find(debt => debt.id === id);
  const paid = existing?.payments.reduce((sum, payment) => sum + payment.amount, 0) || 0;
  if (amount < paid) {
    setMessage(debtMessage, "The original amount cannot be less than payments already recorded.");
    return;
  }
  const debt = {
    id: id || newId(),
    name: document.querySelector("#creditor-name").value.trim(),
    phone: document.querySelector("#creditor-phone").value.trim(),
    amount: Math.round(amount * 100) / 100,
    date,
    dueDate,
    note: document.querySelector("#debt-note").value.trim(),
    payments: existing?.payments || []
  };
  if (!debt.name) {
    setMessage(debtMessage, "Enter the person's name.");
    return;
  }
  if (existing) ledger.debts = ledger.debts.map(item => item.id === id ? debt : item);
  else ledger.debts.push(debt);
  render();
  try {
    await persist();
    debtDialog.close();
  } catch {
    setMessage(debtMessage, "This change was not synced. Reload the latest data before trying again.");
  }
});

function openDebtEditor(id) {
  const debt = ledger.debts.find(item => item.id === id);
  if (!debt) return;
  document.querySelector("#debt-id").value = debt.id;
  document.querySelector("#debt-form-title").textContent = "Edit amount owed";
  document.querySelector("#creditor-name").value = debt.name;
  document.querySelector("#creditor-phone").value = debt.phone;
  document.querySelector("#debt-amount").value = String(debt.amount);
  document.querySelector("#debt-date").value = debt.date;
  document.querySelector("#debt-due").value = debt.dueDate;
  document.querySelector("#debt-note").value = debt.note;
  setMessage(debtMessage, "");
  debtDialog.showModal();
}

function openDebtRepaymentForm(id) {
  const debt = ledger.debts.find(item => item.id === id);
  if (!debt) return;
  const paid = debt.payments.reduce((sum, payment) => sum + payment.amount, 0);
  const due = Math.max(0, debt.amount - paid);
  document.querySelector("#debt-repayment-id").value = id;
  document.querySelector("#debt-repayment-description").textContent = `You still owe ${debt.name} ${formatAmount(due)}.`;
  document.querySelector("#debt-repayment-amount").value = "";
  document.querySelector("#debt-repayment-amount").max = String(due);
  document.querySelector("#debt-repayment-date").value = localDateString();
  setMessage(document.querySelector("#debt-repayment-message"), "");
  debtRepaymentDialog.showModal();
}

debtRepaymentForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (ledgerAccessRole === "view_only") return;
  const id = document.querySelector("#debt-repayment-id").value;
  const debt = ledger.debts.find(item => item.id === id);
  const amount = Number(document.querySelector("#debt-repayment-amount").value);
  const date = document.querySelector("#debt-repayment-date").value;
  const message = document.querySelector("#debt-repayment-message");
  if (!debt || !validMoney(amount) || !isValidDate(date)) {
    setMessage(message, "Enter a valid payment amount and date.");
    return;
  }
  const paid = debt.payments.reduce((sum, payment) => sum + payment.amount, 0);
  const remaining = debt.amount - paid;
  if (amount > remaining + 0.001) {
    setMessage(message, `The amount cannot exceed the remaining ${formatAmount(remaining)}.`);
    return;
  }
  debt.payments.push({ id: newId(), amount: Math.round(amount * 100) / 100, date });
  render();
  try {
    await persist();
    debtRepaymentDialog.close();
  } catch {
    setMessage(message, "This payment was not synced. Reload the latest data before trying again.");
  }
});

async function markDebtPaid(id) {
  if (ledgerAccessRole === "view_only") return;
  const debt = ledger.debts.find(item => item.id === id);
  if (!debt) return;
  const paid = debt.payments.reduce((sum, payment) => sum + payment.amount, 0);
  const remaining = Math.max(0, debt.amount - paid);
  if (!remaining || !confirm(`Mark the remaining ${formatAmount(remaining)} owed to ${debt.name} as paid?`)) return;
  debt.payments.push({ id: newId(), amount: Math.round(remaining * 100) / 100, date: localDateString() });
  render();
  try {
    await persist();
  } catch {
    setSyncStatus("Debt payment not synced. Reload the latest ledger before continuing.", true);
  }
}

document.querySelector("#debt-list").addEventListener("click", async event => {
  if (ledgerAccessRole === "view_only") return;
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const { action, id } = button.dataset;
  if (action === "repay-debt") return openDebtRepaymentForm(id);
  if (action === "full-repay-debt") return markDebtPaid(id);
  if (action === "edit-debt") return openDebtEditor(id);
  const debt = ledger.debts.find(item => item.id === id);
  if (!debt || !confirm(`Delete the amount owed to ${debt.name} and its payment history?`)) return;
  ledger.debts = ledger.debts.filter(item => item.id !== id);
  render();
  try {
    await persist();
  } catch {
    setSyncStatus("Debt deletion not synced. Reload the latest ledger before continuing.", true);
  }
});

document.querySelector("#add-savings").addEventListener("click", () => {
  savingsForm.reset();
  document.querySelector("#savings-id").value = "";
  document.querySelector("#savings-form-title").textContent = "Add a savings place";
  document.querySelector("#savings-balance").value = "0";
  setMessage(savingsMessage, "");
  savingsDialog.showModal();
});

savingsForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (ledgerAccessRole === "view_only") return;
  const id = document.querySelector("#savings-id").value;
  const name = document.querySelector("#savings-name").value.trim();
  const balance = Number(document.querySelector("#savings-balance").value);
  const goalValue = document.querySelector("#savings-goal").value;
  const goal = goalValue === "" ? null : Number(goalValue);
  if (!name || !validMoney(balance, true) || (goal !== null && !validMoney(goal, true))) {
    setMessage(savingsMessage, "Enter a name and valid non-negative amounts.");
    return;
  }
  const pot = { id: id || newId(), name, balance: Math.round(balance * 100) / 100, goal };
  if (id) ledger.savings = ledger.savings.map(item => item.id === id ? pot : item);
  else ledger.savings.push(pot);
  render();
  try {
    await persist();
    savingsDialog.close();
  } catch {
    setMessage(savingsMessage, "This change was not synced. Reload the latest data before trying again.");
  }
});

function openSavingsEditor(id) {
  const pot = ledger.savings.find(item => item.id === id);
  if (!pot) return;
  document.querySelector("#savings-id").value = pot.id;
  document.querySelector("#savings-form-title").textContent = "Edit savings place";
  document.querySelector("#savings-name").value = pot.name;
  document.querySelector("#savings-balance").value = String(pot.balance);
  document.querySelector("#savings-goal").value = pot.goal === null ? "" : String(pot.goal);
  setMessage(savingsMessage, "");
  savingsDialog.showModal();
}

function openSavingsAction(id, direction) {
  const pot = ledger.savings.find(item => item.id === id);
  if (!pot) return;
  document.querySelector("#savings-action-id").value = id;
  document.querySelector("#savings-action-type").value = direction;
  document.querySelector("#savings-action-title").textContent = direction === "deposit" ? "Add money to savings" : "Take money out";
  document.querySelector("#savings-action-description").textContent =
    direction === "deposit" ? pot.name : `${pot.name} has ${formatAmount(pot.balance)} available.`;
  document.querySelector("#savings-action-amount").value = "";
  setMessage(document.querySelector("#savings-action-message"), "");
  document.querySelector("#savings-action-dialog").showModal();
  document.querySelector("#savings-action-amount").focus();
}

document.querySelector("#savings-action-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (ledgerAccessRole === "view_only") return;
  const id = document.querySelector("#savings-action-id").value;
  const direction = document.querySelector("#savings-action-type").value;
  const pot = ledger.savings.find(item => item.id === id);
  const amount = Number(document.querySelector("#savings-action-amount").value);
  const message = document.querySelector("#savings-action-message");
  if (!pot || !["deposit", "withdraw"].includes(direction) || !validMoney(amount)) {
    setMessage(message, "Enter an amount greater than zero.");
    return;
  }
  if (direction === "withdraw" && amount > pot.balance) {
    setMessage(message, `You can take out no more than ${formatAmount(pot.balance)}.`);
    return;
  }
  pot.balance = Math.round((pot.balance + (direction === "deposit" ? amount : -amount)) * 100) / 100;
  render();
  try {
    await persist();
    document.querySelector("#savings-action-dialog").close();
  } catch {
    setMessage(message, "This change was not synced. Reload the latest data before trying again.");
  }
});

async function updateSavingsBalance(id, direction) {
  openSavingsAction(id, direction > 0 ? "deposit" : "withdraw");
}

document.querySelector("#savings-list").addEventListener("click", async event => {
  if (ledgerAccessRole === "view_only") return;
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const { action, id } = button.dataset;
  if (action === "deposit") return updateSavingsBalance(id, 1);
  if (action === "withdraw") return updateSavingsBalance(id, -1);
  if (action === "edit-savings") return openSavingsEditor(id);
  const pot = ledger.savings.find(item => item.id === id);
  if (!pot || !confirm(`Delete the "${pot.name}" savings place?`)) return;
  ledger.savings = ledger.savings.filter(item => item.id !== id);
  render();
  try {
    await persist();
  } catch {
    setSyncStatus("Savings deletion not synced. Reload the latest data before continuing.", true);
  }
});

document.querySelectorAll("#income-list, #costs-list, #latest-entries").forEach(target => {
  target.addEventListener("click", async event => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const transaction = ledger.transactions.find(item => item.id === button.dataset.id);
    if (!transaction) return;
    if (button.dataset.action === "edit-transaction") {
      return openTransactionForm(transaction.type, transaction);
    }
    if (!confirm(`Delete "${transaction.description}"?`)) return;
    ledger.transactions = ledger.transactions.filter(item => item.id !== transaction.id);
    render();
    try {
      await persist();
    } catch {
      setSyncStatus("Entry deletion not synced. Reload the latest data before continuing.", true);
    }
  });
});

currencyInput.addEventListener("change", async () => {
  if (ledgerAccessRole === "view_only") return;
  ledger.currency = currencyInput.value;
  render();
  try {
    await persist();
  } catch {
    setSyncStatus("Currency change not synced. Reload the latest data before continuing.", true);
  }
});

document.querySelector("#logout-button").addEventListener("click", async () => {
  setSyncStatus("Signing out…");
  try {
    const { error } = await client.auth.signOut();
    if (error) throw error;
    showAuthScreen();
  } catch (error) {
    setSyncStatus(`Could not sign out: ${error.message}`, true);
  }
});

document.querySelector("#billing-logout").addEventListener("click", async () => {
  try {
    const { error } = await client.auth.signOut();
    if (error) throw error;
    showAuthScreen();
  } catch (error) {
    setMessage(billingMessage, `Could not sign out: ${error.message}`);
  }
});

document.querySelector("#billing-button").addEventListener("click", () => {
  showBillingScreen(subscription);
});

document.querySelector("#refresh-owner-dashboard").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  setMessage(ownerDashboardMessage, "Refreshing owner dashboard…");
  try {
    await loadOwnerDashboard();
    setMessage(ownerDashboardMessage, "Owner dashboard is up to date.", true);
  } catch (error) {
    setMessage(ownerDashboardMessage, `Could not refresh owner dashboard: ${error.message}`);
  } finally {
    button.disabled = false;
  }
});

function openExemptionRequestDialog() {
  exemptionRequestForm.reset();
  setMessage(exemptionRequestMessage, "");
  if (hasPendingExemptionRequest) {
    setMessage(exemptionRequestMessage, "Your request is already awaiting the owner's decision.");
  }
  exemptionRequestDialog.showModal();
  document.querySelector("#exemption-request-reason").focus();
}

document.querySelector("#request-exemption-button").addEventListener("click", openExemptionRequestDialog);
document.querySelector("#request-exemption-billing").addEventListener("click", openExemptionRequestDialog);

exemptionRequestForm.addEventListener("submit", async event => {
  event.preventDefault();
  const button = document.querySelector("#submit-exemption-request");
  button.disabled = true;
  setMessage(exemptionRequestMessage, "Sending your request…");
  try {
    const reason = document.querySelector("#exemption-request-reason").value.trim();
    const { error } = await client.rpc("submit_customer_exemption_request", { p_reason: reason });
    if (error) throw error;
    exemptionRequestDialog.close();
    exemptionRequestForm.reset();
    await loadExemptionStatus();
    if (!app.hidden) {
      setSyncStatus("Your exemption request was sent to the owner.");
      if (isOwnerAccount) await loadOwnerDashboard();
    } else {
      setMessage(billingMessage, "Your exemption request was sent to the owner.", true);
    }
  } catch (error) {
    const message = `Could not send request: ${error.message}`;
    if (exemptionRequestDialog.open) setMessage(exemptionRequestMessage, message);
    else if (!app.hidden) setSyncStatus(message, true);
    else setMessage(billingMessage, message);
  } finally {
    button.disabled = false;
  }
});

document.querySelectorAll("[data-plan]").forEach(button => {
  button.addEventListener("click", async () => {
    button.disabled = true;
    setMessage(billingMessage, "Connecting to Paynow…");
    try {
      const { data, error } = await client.functions.invoke("create-paynow-payment", {
        body: { plan: button.dataset.plan }
      });
      if (error) throw error;
      if (!data?.redirectUrl) throw new Error(data?.error || "Paynow did not return a checkout link.");
      window.location.assign(data.redirectUrl);
    } catch (error) {
      let detail = error.message || "Please try again later.";
      const response = error.context;
      if (response && typeof response.clone === "function") {
        try {
          const body = await response.clone().json();
          if (typeof body?.error === "string") detail = body.error;
        } catch (responseError) {
          console.warn("Could not read the payment error response.", responseError);
        }
      }
      setMessage(billingMessage, `Could not start payment: ${detail}`);
      button.disabled = false;
    }
  });
});

document.querySelector("#refresh-billing").addEventListener("click", async () => {
  const button = document.querySelector("#refresh-billing");
  button.disabled = true;
  setMessage(billingMessage, "Checking your access status…");
  try {
    subscription = await loadSubscription();
    await loadExemptionStatus();
    if (hasCurrentAccess(subscription)) {
      await loadPersonalLedger();
      scheduleAccessExpiry();
      showDashboard();
    } else {
      showBillingScreen(subscription);
      setMessage(billingMessage, "Your subscription or exemption is not active yet. If a payment was just made, wait briefly and check again.");
    }
  } catch (error) {
    setMessage(billingMessage, `Could not check your subscription: ${error.message}`);
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#csv-button").addEventListener("click", () => {
  const transactions = activeTransactions();
  if (!transactions.length) {
    setSyncStatus("There are no transactions in this period to export.", true);
    return;
  }
  if (!confirm("CSV files are not encrypted. Anyone with access to the exported file can read it. Continue?")) return;
  const escape = value => {
    const text = String(value ?? "");
    const safeText = /^[=+\-@]/.test(text) ? `'${text}` : text;
    return `"${safeText.replace(/"/g, '""')}"`;
  };
  const rows = [
    ["Date", "Description", "Category", "Type", "Amount", "Note"],
    ...transactions.map(item => [item.date, item.description, item.category, item.type, item.amount.toFixed(2), item.note])
  ];
  downloadFile(`financial-ledger-${localDateString()}.csv`, `\uFEFF${rows.map(row => row.map(escape).join(",")).join("\r\n")}`, "text/csv;charset=utf-8");
  setSyncStatus("CSV exported. The file is not encrypted.");
});

function downloadFile(filename, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

document.querySelector("#backup-button").addEventListener("click", async () => {
  try {
    const passphrase = window.prompt("Choose a backup passphrase (at least 10 characters). It is needed to restore this file.");
    if (passphrase === null) return;
    if (passphrase.length < 10) throw new Error("Use a passphrase with at least 10 characters.");
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKey(passphrase, salt);
    const payload = await encryptPayload(ledger, key, salt);
    const backup = { format: BACKUP_FORMAT, version: BACKUP_VERSION, ...payload };
    downloadFile(`financial-ledger-backup-${localDateString()}.json`, JSON.stringify(backup, null, 2), "application/json");
    setSyncStatus("Encrypted backup downloaded. Keep your passphrase safe.");
  } catch (error) {
    setSyncStatus(`Could not create backup: ${error.message}`, true);
  }
});

document.querySelector("#restore-button").addEventListener("click", () => restoreFileInput.click());

restoreFileInput.addEventListener("change", event => {
  restoreFile = event.target.files[0] || null;
  event.target.value = "";
  if (!restoreFile) return;
  setMessage(restoreMessage, "");
  document.querySelector("#restore-passphrase").value = "";
  restoreDialog.showModal();
  document.querySelector("#restore-passphrase").focus();
});

restoreForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (!restoreFile) return;
  setMessage(restoreMessage, "");
  try {
    const backup = JSON.parse(await restoreFile.text());
    if (
      backup?.format !== BACKUP_FORMAT ||
      ![1, 2, BACKUP_VERSION].includes(backup.version) ||
      typeof backup.salt !== "string" ||
      typeof backup.iv !== "string" ||
      typeof backup.ciphertext !== "string"
    ) {
      throw new Error("This is not a supported encrypted ledger backup.");
    }
    const backupSalt = decodeBase64(backup.salt);
    if (backupSalt.length !== 16) throw new Error("The backup encryption data is damaged.");
    const backupKey = await deriveKey(document.querySelector("#restore-passphrase").value, backupSalt);
    const decrypted = await decryptPayload(backup, backupKey);
    const imported = backup.version === 1
      ? validateLedger({ ...decrypted, loans: [], savings: [] })
      : validateLedger(decrypted);
    if (!confirm("Replace the data in your personal ledger with this backup?")) return;
    await saveQueue.catch(() => {});
    await savePersonalLedger(imported);
    ledger = imported;
    render();
    restoreDialog.close();
    restoreFile = null;
    setSyncStatus("Backup restored to your personal ledger.");
  } catch (error) {
    if (error.code === "40001" || /ledger changed in another session/i.test(error.message)) {
      document.querySelector("#reload-button").hidden = false;
    }
    setMessage(restoreMessage, `Could not restore backup: ${error.message}`);
  }
});

document.querySelector("#reload-button").addEventListener("click", async () => {
  const button = document.querySelector("#reload-button");
  button.disabled = true;
  try {
    const row = await loadPersonalRecord();
    const latest = row ? validateLedger(row.ledger_data) : emptyLedger();
    revision = Number(row?.revision || 0);
    ledger = latest;
    render();
    document.querySelector("#reload-button").hidden = true;
    setSyncStatus("Your latest ledger data is loaded.");
  } catch (error) {
    setSyncStatus(`Could not load your latest ledger: ${error.message}`, true);
  } finally {
    button.disabled = false;
  }
});

document.querySelectorAll("[data-close-dialog]").forEach(button => {
  button.addEventListener("click", () => button.closest("dialog").close());
});

restoreDialog.addEventListener("close", () => {
  document.querySelector("#restore-passphrase").value = "";
  restoreFile = null;
});

async function initialize() {
  setAuthMode("signin");
  if (!window.crypto?.subtle || !window.crypto?.getRandomValues) {
    setMessage(authMessage, "This browser does not support secure encryption. Please use an up-to-date browser.");
    document.querySelector("#auth-submit").disabled = true;
    return;
  }
  const config = window.LEDGER_SUPABASE_CONFIG;
  if (!config?.url || !config?.publishableKey || !window.supabase?.createClient) {
    setMessage(authMessage, "Supabase is not configured. Check supabase-config.js and your internet connection.");
    return;
  }
  try {
    client = window.supabase.createClient(config.url, config.publishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    });
    client.auth.onAuthStateChange((event, nextSession) => {
      if (event === "SIGNED_OUT") {
        showAuthScreen();
      } else if (event === "PASSWORD_RECOVERY") {
        passwordRecoveryActive = true;
        showAuthScreen();
        setAuthMode("newpassword");
      } else if (event === "SIGNED_IN" && nextSession && !session?.user) {
        queueMicrotask(() => activateSession(nextSession));
      }
    });
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    if (data.session) await activateSession(data.session);
  } catch (error) {
    setMessage(authMessage, `Could not initialize Supabase: ${error.message}`);
  }
}

initialize();
const FAQS=[
["How do I add income or expense?","Tap Money in for income, or Cost for expense. Enter description, amount, date and category, then Save entry.",["income","expense","cost","add money","salary"]],
["How do I record money I lent someone?","Go to Loans tab, tap Add a loan, enter person's name, phone, amount and date. Their balance will show under Still owes.",["lent","loan","owes me","borrow"]],
["How do I record repayment?","Go to Loans, find the person, tap Record paid back, enter amount and date. Or Mark fully repaid if they cleared it.",["repayment","paid back","repaid","pay back"]],
["How do I record money I owe?","Go to Debts / I Owe tab, add the person, amount and date. Record payment when you pay them.",["i owe","debt","owe someone"]],
["I paid but Premium did not activate","Wait 2 minutes and sign out and in again. If still not active, type your payment date and phone number used here and Support will check.",["paid","premium","activate","payment","paynow"]],
["I forgot my password","On sign in screen tap Forgot password, enter your account email, open reset link sent to email.",["password","forgot","reset","login","sign in"]],
["Is my data private?","Yes. Your ledger is in your own account. Other customers cannot see your entries.",["private","privacy","safe","data"]],
["How do I backup or restore?","Use Export to save a backup file, keep it safe. Use Restore backup to load it back.",["backup","restore","export"]]
];
const helpBox=document.querySelector("#helpBox"),helpMsgs=document.querySelector("#helpMsgs"),helpQs=document.querySelector("#helpQs");
function addMsg(t,c){const p=document.createElement("p");p.className=c;p.textContent=t;helpMsgs.append(p);helpMsgs.scrollTop=helpMsgs.scrollHeight}
FAQS.forEach(f=>{const b=document.createElement("button");b.type="button";b.textContent=f[0];b.onclick=()=>{addMsg(f[0],"me");setTimeout(()=>addMsg(f[1],"bot"),300)};helpQs.append(b)});
document.querySelector("#supportBtn").onclick=()=>helpBox.hidden=!helpBox.hidden;
document.querySelector("#helpClose").onclick=()=>helpBox.hidden=true;
document.querySelector("#helpForm").onsubmit=async e=>{
 e.preventDefault();const input=document.querySelector("#helpInput");const q=input.value.trim();if(!q)return;input.value="";addMsg(q,"me");
 const low=q.toLowerCase();const hit=FAQS.find(f=>f[2].some(k=>low.includes(k)));
 if(hit){setTimeout(()=>addMsg(hit[1],"bot"),300);return}
try{
   const emailMatch=q.match(/[^\s]+@[^\s]+\.[^\s]+/);
   if(!session?.user && !emailMatch){
     addMsg("If you are having challenges to sign in or create account, send a message with your email included: my email is name@gmail.com, I cannot create account. Otherwise, please sign in first and ask your question.","bot");return;
   }
   const {error}=await client.from("support_requests").insert({
     user_id:session?.user?.id||null,
     email:session?.user?.email||emailMatch[0],
     message:q
   });
   if(error)throw error;
   addMsg("I could not answer that automatically. I have sent it to Support. We will contact you soon on your email.","bot");
 }catch(err){addMsg("Error: "+err.message+" | session: "+(session?.user?.email||"none"),"bot")}
};
// Admin Support Inbox
const ADMIN_EMAIL="privatefinancialledgersledgers@gmail.com";
const adminBtn=document.createElement("button");
adminBtn.textContent="Support Inbox";
adminBtn.style.cssText="position:fixed;right:16px;bottom:90px;z-index:9999;padding:12px 16px;border-radius:999px;display:none";
document.body.appendChild(adminBtn);

const adminPanel=document.createElement("div");
adminPanel.style.cssText="position:fixed;inset:0;background:#fff;z-index:10000;overflow:auto;padding:16px;display:none";
document.body.appendChild(adminPanel);

setInterval(()=>{
  adminBtn.style.display=(session?.user?.email===ADMIN_EMAIL)?"block":"none";
},1000);

/ Admin Dashboard + Customer Support
const ADMIN_EMAIL = "privatefinancialledgersledgers@gmail.com";
const isAdmin = () => session?.user?.email === ADMIN_EMAIL;

const adminBtn = document.createElement("button");
adminBtn.textContent = "Admin";
adminBtn.style.cssText = "position:fixed;right:16px;bottom:90px;z-index:9999;padding:12px 16px;border-radius:999px;display:none";
document.body.appendChild(adminBtn);

const adminPanel = document.createElement("div");
adminPanel.style.cssText = "position:fixed;inset:0;background:#fff;z-index:10000;overflow:auto;padding:16px;display:none";
document.body.appendChild(adminPanel);

setInterval(() => { adminBtn.style.display = isAdmin() ? "block" : "none"; }, 1000);

function memberStatus(r) {
  if (r.is_exempt && (!r.exemption_ends_at || new Date(r.exemption_ends_at) > new Date())) return "Exempted";
  if (r.sub_status === "active" || Number(r.paid_orders) > 0) return "Paid";
  if (r.sub_status === "trialing") return "Trialing";
  return "Not Paid";
}

adminBtn.onclick = async () => {
  adminPanel.style.display = "block";
  adminPanel.innerHTML = "<button onclick=\"this.parentElement.style.display='none'\">Close</button><h2>Admin</h2><button id='tabCustomers'>Customer Database</button> <button id='tabSupport'>Support Responses</button><div id='adminBody'>Loading...</div>";
  const body = document.getElementById("adminBody");
  const { data: members, error } = await client.rpc("get_admin_overview");
  if (error) { body.textContent = "Error: " + error.message; return; }

  const showCustomers = () => {
    body.innerHTML = "<h3>Customer Database</h3>";
    members.forEach(m => {
      const d = document.createElement("div");
      d.style.cssText = "border:1px solid #ccc;border-radius:12px;padding:12px;margin:10px 0";
      d.textContent = ${m.email} | Joined: ${new Date(m.joined_at).toLocaleDateString()} | Last login: ${m.last_sign_in_at ? new Date(m.last_sign_in_at).toLocaleString() : "never"} | Status: ${memberStatus(m)} | Open support: ${m.open_support};
      body.appendChild(d);
    });
  };

  const showSupport = async () => {
    body.innerHTML = "<h3>Support Responses</h3><p>Loading...</p>";
    const { data: tickets, error } = await client.from("support_requests").select("*").neq("status", "resolved").order("created_at", { ascending: false });
    if (error) { body.textContent = "Error: " + error.message; return; }
    body.querySelector("p").remove();
    const byEmail = {};
    tickets.forEach(t => { (byEmail[t.email] = byEmail[t.email] || []).push(t); });
    Object.entries(byEmail).sort((a, b) => b[1].length - a[1].length).forEach(([email, list]) => {
      const box = document.createElement("div");
      box.style.cssText = "border:1px solid #ccc;border-radius:12px;padding:12px;margin:12px 0";
      const head = document.createElement("h4");
      head.textContent = ${email}  (${list.length} unresolved);
      box.appendChild(head);
      list.forEach(t => {
        const p = document.createElement("p");
        p.textContent = ${new Date(t.created_at).toLocaleString()} - ${t.message};
        box.appendChild(p);
      });
      const reply = document.createElement("textarea");
      reply.placeholder = "Reply to this customer...";
      reply.style.cssText = "width:100%;min-height:80px";
      const send = document.createElement("button");
      send.textContent = "Send Reply";
      send.onclick = async () => {
        if (!reply.value.trim()) return alert("Type a reply first");
        send.textContent = "Sending...";
        const { error } = await client.from("support_requests").update({ reply: reply.value.trim(), status: "replied" }).in("id", list.map(x => x.id));
        if (error) { alert("Error: " + error.message); send.textContent = "Send Reply"; return; }
        send.textContent = "Reply Sent ✓";
      };
      box.append(reply, send);
      body.appendChild(box);
    });
    if (!tickets.length) body.innerHTML += "<p>No open issues.</p>";
  };

  document.getElementById("tabCustomers").onclick = showCustomers;
  document.getElementById("tabSupport").onclick = showSupport;
  showCustomers();
};
