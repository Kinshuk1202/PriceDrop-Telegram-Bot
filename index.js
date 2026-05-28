const { Telegraf }            = require("telegraf");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore }        = require("firebase-admin/firestore");
const axios                   = require("axios");
const cheerio                 = require("cheerio");
const cron = require("node-cron");
require("dotenv").config();

//CONFIG
const TOKEN      = process.env.TELEGRAM_TOKEN;
const CHAT_ID    = process.env.TELEGRAM_CHAT_ID;
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const MODE       = process.env.MODE || "bot";

if (!TOKEN || !CHAT_ID || !GEMINI_KEY) {
  console.error("❌ Missing env vars. Check TELEGRAM_TOKEN, TELEGRAM_CHAT_ID, GEMINI_API_KEY");
  process.exit(1);
}

//FIREBASE FIRESTORE
let firestoreDb;

function initFirebase() {
  try {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    initializeApp({ credential: cert(serviceAccount) });
    firestoreDb = getFirestore();
    console.log("✅ Firebase connected");
  } catch (e) {
    console.error("❌ Firebase init failed:", e.message);
    process.exit(1);
  }
}

async function addProduct(name, url, price, priceStr) {
  const now = new Date().toLocaleString("en-IN");
  await firestoreDb.collection("products").doc(name).set({
    name,
    url,
    maxPrice:        price,
    maxPriceStr:     priceStr,
    currentPrice:    price,
    currentPriceStr: priceStr,
    addedOn:         now,
    lastChecked:     now,
  });
}

async function getAllProducts() {
  const snap = await firestoreDb.collection("products").get();
  return snap.docs.map(d => d.data());
}

async function getProduct(name) {
  const snap = await firestoreDb.collection("products").get();
  return snap.docs
    .map(d => d.data())
    .find(p => p.name.toLowerCase().includes(name.toLowerCase()));
}

async function updatePrices(name, newPrice, newPriceStr, currentMaxPrice) {
  const now = new Date().toLocaleString("en-IN");
  const ref = firestoreDb.collection("products").doc(name);
  if (newPrice > currentMaxPrice) {
    await ref.update({
      maxPrice:        newPrice,
      maxPriceStr:     newPriceStr,
      currentPrice:    newPrice,
      currentPriceStr: newPriceStr,
      lastChecked:     now,
    });
  } else {
    await ref.update({
      currentPrice:    newPrice,
      currentPriceStr: newPriceStr,
      lastChecked:     now,
    });
  }
}

async function deleteProduct(name) {
  const product = await getProduct(name);
  if (!product) return false;
  await firestoreDb.collection("products").doc(product.name).delete();
  return true;
}

// PRICE FETCH

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
];
const randomUA = () => USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

const AMAZON_SELECTORS = [
  "#priceblock_ourprice",
  "#priceblock_dealprice",
  "#priceblock_saleprice",
  "span.a-price-whole",
  ".a-price .a-offscreen",
  "#corePrice_feature_div .a-offscreen",
  "#apex_offerDisplay_desktop .a-offscreen",
  "#buyNewSection .a-price .a-offscreen",
  "#price_inside_buybox",
  "#newBuyBoxPrice",
];

const FLIPKART_SELECTORS = [
  "div._30jeq3._16Jk6d",
  "div._30jeq3",
  "._1vC4OE._3qQ9m1",
  "div._25b18",
];

const GENERIC_SELECTORS = [
  '[class*="price"]',
  '[class*="Price"]',
  '[id*="price"]',
  '[id*="Price"]',
  '[class*="amount"]',
  'meta[property="product:price:amount"]',
];

function trySelectors($, selectors, isMeta = false) {
  for (const sel of selectors) {
    const el  = $(sel).first();
    const txt = isMeta ? el.attr("content") : el.text().trim();
    if (!txt) continue;
    const num = parseFloat(txt.replace(/[^0-9.]/g, ""));
    if (!isNaN(num) && num > 1) {
      const priceStr = txt.includes("₹") || txt.includes("$")
        ? txt.replace(/\s+/g, "")
        : `₹${num.toLocaleString("en-IN")}`;
      return { price: num, priceStr };
    }
  }
  return null;
}

async function askGemini(pageText) {
  const prompt =
    `Extract the current selling price from this product page text.\n\n` +
    `Page text:\n${pageText}\n\n` +
    `Return ONLY this JSON on one line, nothing else:\n` +
    `{"price":799,"priceStr":"₹799","productName":"Short Name Under 40 Chars"}\n` +
    `If no price found: {"price":null,"priceStr":null,"productName":null}`;

  const resp = await axios.post(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_KEY}`,
    {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 200, temperature: 0.0 },
    },
    { timeout: 30000 }
  );

  const raw   = resp.data.candidates[0].content.parts[0].text.trim();
  const match = raw.match(/\{[^{}]*\}/);
  if (!match) return { price: null, priceStr: null };
  const data  = JSON.parse(match[0]);
  return { price: data.price || null, priceStr: data.priceStr || null };
}

async function fetchPrice(url) {
  try {
    const resp = await axios.get(url, {
      headers: {
        "User-Agent":      randomUA(),
        "Accept":          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-IN,en;q=0.9",
        "Accept-Encoding": "gzip, deflate, br",
        "Connection":      "keep-alive",
      },
      timeout: 300000,
    });

    const $ = cheerio.load(resp.data);

    let result = null;

    if (url.includes("amazon")) {
      result = trySelectors($, AMAZON_SELECTORS);
    } else if (url.includes("flipkart")) {
      result = trySelectors($, FLIPKART_SELECTORS);
    }

    if (!result) {
      result = trySelectors($, GENERIC_SELECTORS);
      if (!result) {
        const metaVal = $('meta[property="product:price:amount"]').attr("content");
        if (metaVal) {
          const num = parseFloat(metaVal.replace(/[^0-9.]/g, ""));
          if (!isNaN(num) && num > 1)
            result = { price: num, priceStr: `₹${num.toLocaleString("en-IN")}` };
        }
      }
    }

    if (result) return result;

    $("script, style, nav, footer, header, iframe, noscript, svg").remove();
    const priceSection = $(
      "#corePriceDisplay_desktop_feature_div, #apex_offerDisplay_desktop, " +
      "#corePrice_feature_div, #buybox, #rightCol, #centerCol"
    ).text().replace(/\s+/g, " ").trim().slice(0, 3000);

    const pageText = priceSection || $("body").text().replace(/\s+/g, " ").trim().slice(0, 3000);
    return await askGemini(pageText);

  } catch (err) {
    if (err.response?.status === 403 || err.response?.status === 503) {
      console.warn(`Site blocked request for ${url} (${err.response.status})`);
    } else {
      console.error(`fetchPrice error: ${err.message}`);
    }
    return { price: null, priceStr: null };
  }
}

// TELEGRAM BOT 
// /start  /help → instructions
// /list         → all products with maxPrice vs currentPrice
// /price <name> → live price check
// /delete <name>→ remove product
// /checkAll → check price update for all items
// free text     → add product (Name + URL)
function startBot() {
  const bot = new Telegraf(TOKEN);

  bot.start((ctx) => ctx.replyWithMarkdown(
    `👋 *Price Drop Alert Bot*\n\n` +
    `I track prices and alert you when they drop!\n\n` +
    `*Add a product — just send:*\n` +
    `\`Product Name https://site.com/product\`\n\n` +
    `*Commands:*\n` +
    `/list — All tracked products\n` +
    `/price <name> — Check live price of a added product\n` +
    `/delete <name> — Stop tracking for a product\n` +
    `/checkAll → check price update for all items\n` +
    `/help — show all commands`
  ));

  bot.help((ctx) => ctx.replyWithMarkdown(
    `*Commands:*\n` +
    `/list — All tracked products\n` +
    `/price <name> — Check live price of a added product\n` +
    `/delete <name> — Stop tracking for a product\n` +
    `/checkAll → check price update for all items\n\n` +
    `*Add a product:*\n` +
    `\`Sony XM5 https://amazon.in/dp/xxx\``
  ));

  // /list
  bot.command("list", async (ctx) => {
    try {
      const products = await getAllProducts();
      if (!products.length)
        return ctx.reply("📭 No products tracked yet.\n\nSend a name + URL to start!");

      let text = "📋 *Tracked Products:*\n\n";
      for (const p of products) {
        const isLower  = p.currentPrice && p.maxPrice && p.currentPrice < p.maxPrice;
        const badge    = isLower ? "🔻 Below max!" : "➡️ At max price";
        text += `🔹 *${p.name}*\n`;
        text += `   📈 Max price     : \`${p.maxPriceStr     || "N/A"}\`\n`;
        text += `   💰 Current price : \`${p.currentPriceStr || "N/A"}\`\n`;
        text += `   ${badge}\n`;
        text += `   📅 Added: ${p.addedOn}\n`;
        text += `   🔗 [Link](${p.url})\n\n`;
      }
      ctx.replyWithMarkdown(text, { disable_web_page_preview: true });
    } catch (e) {
      ctx.reply("❌ Error fetching list. Try again.");
    }
  });

  // /price <name>
  bot.command("price", async (ctx) => {
    const name = ctx.message.text.replace("/price", "").trim();
    if (!name) return ctx.reply("Usage: /price <product name>\nExample: /price iPhone 15");

    const product = await getProduct(name);
    if (!product)
      return ctx.replyWithMarkdown(`❌ *${name}* not found. Use /list to see all products.`);

    await ctx.replyWithMarkdown(`🔍 Checking price for *${product.name}*…`);
    const { price, priceStr } = await fetchPrice(product.url);

    if (price) {
      await updatePrices(product.name, price, priceStr, product.maxPrice);
      const diff     = product.maxPrice - price;
      const isLower  = price < product.maxPrice;
      const isHigher = price > product.maxPrice;
      ctx.replyWithMarkdown(
        `💰 *${product.name}*\n\n` +
        `📈 Max price     : \`${product.maxPriceStr}\`\n` +
        `💵 Current price : \`${priceStr}\`\n\n` +
        (isLower
          ? `📉 *Down ₹${diff.toLocaleString("en-IN")} from max price!*`
          : isHigher
          ? `📈 Price rose — max updated to \`${priceStr}\``
          : `➡️ Same as max price`) +
        `\n\n🔗 [View Product](${product.url})`,
        { disable_web_page_preview: true }
      );
    } else {
      ctx.replyWithMarkdown(
        `⚠️ Couldn't fetch price for *${product.name}*.\n` +
        `The site may be blocking requests. Try again later.`
      );
    }
  });
  //run check for all
  bot.command("checkAll", async(ctx) => {
    runDailyCheck().catch(console.error);
  });
  // /delete <name>
  bot.command("delete", async (ctx) => {
    const name = ctx.message.text.replace("/delete", "").trim();
    if (!name) return ctx.reply("Usage: /delete <product name>");
    const deleted = await deleteProduct(name);
    deleted
      ? ctx.replyWithMarkdown(`🗑️ *${name}* removed from tracking.`)
      : ctx.replyWithMarkdown(`❌ *${name}* not found. Use /list.`);
  });

  // free text — add product
  bot.on("text", async (ctx) => {
    const text = ctx.message.text || "";
    if (text.startsWith("/")) return;

    const urlMatch = text.match(/https?:\/\/\S+/);
    if (!urlMatch)
      return ctx.replyWithMarkdown(
        "❓ To add a product send:\n`Product Name https://link`\n\nOr use /help"
      );

    const url  = urlMatch[0];
    const name = text.replace(url, "").trim();
    if (!name)
      return ctx.replyWithMarkdown(
        "Please include a name!\nExample:\n`Zatanna Book https://amazon.in/dp/xxx`"
      );

    await ctx.replyWithMarkdown(`🔍 Fetching price for *${name}*…`);
    const { price, priceStr } = await fetchPrice(url);
    await addProduct(name, url, price, priceStr || "N/A");

    if (price) {
      ctx.replyWithMarkdown(
        `✅ *${name}* added!\n\n` +
        `📈 Max price     : \`${priceStr}\`\n` +
        `💰 Current price : \`${priceStr}\`\n` +
        `🔔 Alert will be sent when price drops below max.\n` +
        `📅 Checked daily at 8am`
      );
    } else {
      ctx.replyWithMarkdown(
        `⚠️ Added *${name}* but couldn't read the price right now.\n` +
        `Will retry at the next daily check (8am).`
      );
    }
  });

  bot.launch();
  console.log("🤖 Bot running…");
  process.once("SIGINT",  () => bot.stop("SIGINT"));
  process.once("SIGTERM", () => bot.stop("SIGTERM"));
}

//DAILY PRICE CHECK (MODE=check, cron job)
async function runDailyCheck() {
  console.log(`[${new Date().toLocaleString()}] Running daily price check…`);
  const bot      = new Telegraf(TOKEN);
  const products = await getAllProducts();

  if (!products.length) {
    console.log("No products to check.");
    return;
  }

  const drops = [];
  const rises = [];

  for (const p of products) {
    console.log(`Checking: ${p.name}`);
    const { price, priceStr } = await fetchPrice(p.url);

    if (price === null) {
      console.warn(`Could not fetch: ${p.name}`);
      continue;
    }

    if (p.maxPrice && price < p.maxPrice) {
      drops.push({
        name:     p.name,
        url:      p.url,
        maxStr:   p.maxPriceStr,
        maxPrice: p.maxPrice,
        newPrice: price,
        newStr:   priceStr,
        saved:    p.maxPrice - price,
        pct:      (((p.maxPrice - price) / p.maxPrice) * 100).toFixed(1),
    });
} else if (p.maxPrice && price > p.maxPrice) {
    rises.push({ name: p.name, oldStr: p.maxPriceStr, newStr: priceStr });
}

await updatePrices(p.name, price, priceStr, p.maxPrice || price);
await new Promise(r => setTimeout(r, 2000));
  }

  let msg = "";

  if (drops.length) {
    msg += "🚨 *PRICE DROP ALERTS!*\n\n";
    for (const d of drops) {
      msg += `🔥 *${d.name}*\n`;
      msg += `   📈 Max price  : \`${d.maxStr}\`\n`;
      msg += `   📉 Now        : \`${d.newStr}\`\n`;
      msg += `   💰 You save   : \`₹${d.saved.toLocaleString("en-IN")} (${d.pct}% off!)\`\n`;
      msg += `   🔗 [Buy Now](${d.url})\n\n`;
    }
  }

  if (rises.length) {
    msg += "📈 *Price increases (max updated):*\n";
    for (const r of rises)
      msg += `   • *${r.name}*: \`${r.oldStr}\` → \`${r.newStr}\`\n`;
    msg += "\n";
  }

  if (!drops.length && !rises.length) {
    msg = `📊 Daily check done — No price changes today. (${new Date().toLocaleDateString("en-IN")})`;
  }

  await bot.telegram.sendMessage(CHAT_ID, msg, {
    parse_mode: "Markdown",
    disable_web_page_preview: true,
  });
  console.log(`Done. Drops: ${drops.length}, Rises: ${rises.length}`);
}


initFirebase();

if (MODE === "check") {
  // manual one-off run (for testing)
  runDailyCheck().then(() => process.exit(0)).catch(console.error);
} else {
  startBot();
  cron.schedule("00 8 * * *", () => {
    console.log("⏰ Running scheduled daily price check…");
    runDailyCheck().catch(console.error);
  }, { scheduled:true, timezone: "Asia/Kolkata" });
  console.log("⏰ Daily price check scheduled at 8:00 AM IST");
}

// DUMMY HTTP SERVER (Render requirement)
const http = require("http");
const PORT = process.env.PORT || 3000;

if (MODE === "bot") {
  http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("✅ Price Tracker Bot is running\n");
  }).listen(PORT, () => {
    console.log(`🌐 HTTP server listening on port ${PORT}`);
  });
}