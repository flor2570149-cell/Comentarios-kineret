import express from "express";
import { rateLimit } from "express-rate-limit";

const app = express();
const port = process.env.PORT || 3000;

app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

app.use("/api/", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Se alcanzó el límite temporal de solicitudes. Espera unos minutos e inténtalo de nuevo." }
}));

app.post("/api/comments", async (req, res) => {
  try {
    const { prompt, text } = req.body || {};
    if (typeof prompt !== "string" || typeof text !== "string") {
      return res.status(400).json({ error: "Falta el texto de la guía o las instrucciones." });
    }
    if (text.trim().length < 200) {
      return res.status(400).json({ error: "Pega el texto completo de la guía (al menos 200 caracteres)." });
    }
    if (text.length > 40000) {
      return res.status(413).json({ error: "El texto es demasiado largo. Pega una parte más corta de la guía." });
    }

    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;
    const model = process.env.CLOUDFLARE_MODEL || "@cf/openai/gpt-oss-20b";

    if (!accountId || !apiToken) {
      return res.status(503).json({ error: "Falta configurar Cloudflare en las variables privadas del servidor." });
    }

    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: prompt },
          { role: "user", content: "Prepara los comentarios basándote únicamente en el siguiente material. No inventes referencias ni contenido.\n\nTEXTO DE LA GUÍA:\n" + text }
        ],
        max_tokens: 4096,
        temperature: 0.4
      })
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Cloudflare AI error:", response.status, JSON.stringify(payload.errors || payload));
      const status = response.status === 401 || response.status === 403 ? 503 :
        response.status === 429 ? 429 : 502;
      const message = status === 503
        ? "Cloudflare rechazó la autenticación o los permisos. Revisa el token y los permisos Workers AI."
        : status === 429
          ? "Se alcanzó el límite temporal de uso de la IA. Inténtalo más tarde."
          : "Cloudflare no pudo generar la respuesta. Inténtalo de nuevo más tarde.";
      return res.status(status).json({ error: message });
    }

    const answer = payload.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) {
      console.error("Respuesta inesperada de Cloudflare:", JSON.stringify(payload).slice(0, 1200));
      return res.status(502).json({ error: "La IA respondió en un formato inesperado. Inténtalo otra vez." });
    }
    return res.json({ text: answer });
  } catch (error) {
    console.error("Error al generar comentarios:", error?.message || "unknown");
    return res.status(500).json({ error: "No se pudieron generar los comentarios. Comprueba la configuración del servidor e inténtalo de nuevo." });
  }
});

app.listen(port, () => console.log(`Comentarios disponible en el puerto ${port}`));
