const GENERIC_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "ukr.net",
  "i.ua",
  "meta.ua",
  "bigmir.net",
  "outlook.com",
  "hotmail.com",
  "yahoo.com",
  "icloud.com",
  "mail.ru",
  "proton.me",
  "protonmail.com",
]);

/**
 * Чи email зареєстрований на загальнодоступному поштовому сервісі
 * (gmail, ukr.net тощо), а не на корпоративному домені компанії.
 *
 * Це лише допоміжний сигнал для адміна при ручній верифікації — НЕ підстава
 * для автоматичного рішення. ФОП з gmail.com може бути цілком легальним
 * (наприклад, виконроб бригади), тому цей прапорець не повинен блокувати
 * верифікацію сам по собі.
 */
export function isGenericEmailDomain(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase();
  return domain ? GENERIC_EMAIL_DOMAINS.has(domain) : false;
}

/**
 * Чи email на домені mil.gov.ua (Міноборони/ЗСУ). Додатковий сигнал
 * довіри для адміна при верифікації військових вакансій — НЕ строга
 * вимога: Нацгвардія, ССО, Нацполіція та інші силові структури не
 * підпорядковані Міноборони й не використовують цей домен, тож його
 * відсутність сама по собі нічого не означає.
 */
export function isMilGovUaDomain(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase();
  return domain === "mil.gov.ua" || (domain?.endsWith(".mil.gov.ua") ?? false);
}

// Чи пошта роботодавця на домені його сайту (hr@acme.be і https://www.acme.be).
// Сигнал для адмін-верифікації зарубіжної компанії: шахрай з безкоштовною
// поштою чи чужим доменом цього не пройде. Піддомен сайту вважається збігом
// (mail.acme.be → acme.be), підрядок — ні (fakeacme.be ≠ acme.be).
export function emailMatchesWebsite(
  email: string | null | undefined,
  website: string | null | undefined,
): boolean {
  if (!email || !website) return false;
  const emailDomain = email.split("@")[1]?.toLowerCase().trim();
  if (!emailDomain) return false;
  let host: string;
  try {
    host = new URL(website.includes("://") ? website : `https://${website}`)
      .hostname.toLowerCase()
      .replace(/^www\./, "");
  } catch {
    return false;
  }
  return emailDomain === host || emailDomain.endsWith(`.${host}`);
}
