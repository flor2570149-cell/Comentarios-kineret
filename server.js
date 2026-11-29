import express from "express";
import { rateLimit } from "express-rate-limit";

const app = express();
app.set("trust proxy", 1);
const port = process.env.PORT || 3000;

app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

app.use("/api/", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: "Se alcanzó el límite temporal de solicitudes. Espera unos minutos e inténtalo de nuevo."
  }
}));

// Lee la respuesta de Cloudflare en streaming y reúne únicamente
// el texto final, sin mostrar el razonamiento interno del modelo.
async function readStreamedAnswer(response) {
  if (!response.body) {
    throw new Error("Cloudflare no entregó un flujo de respuesta.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let buffer = "";
  let answer = "";

  function processLine(line) {
    const trimmed = line.trim();

    if (!trimmed.startsWith("data:")) return;

    const data = trimmed.slice(5).trim();

    if (!data || data === "[DONE]") return;

    try {
      const chunk = JSON.parse(data);
      const choice = chunk.choices?.[0];

      const content =
        choice?.delta?.content ??
        choice?.message?.content;

      if (typeof content === "string") {
        answer += content;
      }
    } catch {
      // Ignora líneas que no contienen un fragmento JSON válido.
    }
  }

  try {
    while (true) {
      const { value, done } = await reader.read();

      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const line of lines) {
        processLine(line);
      }
    }

    buffer += decoder.decode();

    if (buffer.trim()) {
      processLine(buffer);
    }
  } finally {
    reader.releaseLock();
  }

  return answer.trim();
}

app.post("/api/comments", async (req, res) => {
  try {
    const { prompt, text } = req.body || {};

    if (typeof prompt !== "string" || typeof text !== "string") {
      return res.status(400).json({
        error: "Falta el texto de la guía o las instrucciones."
      });
    }

    if (text.trim().length < 200) {
      return res.status(400).json({
        error: "Pega el texto completo de la guía (al menos 200 caracteres)."
      });
    }

    if (text.length > 40000) {
      return res.status(413).json({
        error: "El texto es demasiado largo. Pega una parte más corta de la guía."
      });
    }

    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;
    const model = process.env.CLOUDFLARE_MODEL || "@cf/openai/gpt-oss-20b";

    if (!accountId || !apiToken) {
      return res.status(503).json({
        error: "Falta configurar Cloudflare en las variables privadas del servidor."
      });
    }

    const endpoint =
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content: prompt
          },
          {
            role: "user",
            content:
              "Prepara los comentarios basándote únicamente en el siguiente material. " +
              "No inventes referencias ni contenido.\n\n" +
              "TEXTO DE LA GUÍA:\n" + text
          }
        ],
        max_tokens: 8192,
        temperature: 0.4,
        stream: true
      })
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      console.error(
        "Cloudflare AI error:",
        response.status,
        errorBody.slice(0, 500)
      );

      const status =
        response.status === 401 || response.status === 403 ? 503 :
        response.status === 429 ? 429 : 502;

      const message = status === 503
        ? "Cloudflare rechazó la autenticación o los permisos. Revisa el token y los permisos Workers AI."
        : status === 429
          ? "Se alcanzó el límite temporal de uso de la IA. Inténtalo más tarde."
          : "Cloudflare no pudo generar la respuesta. Inténtalo de nuevo más tarde.";

      return res.status(status).json({ error: message });
    }

    const answer = await readStreamedAnswer(response);

    if (!answer) {
      console.error("Cloudflare terminó sin entregar texto final.");

      return res.status(502).json({
        error: "La IA no pudo completar los comentarios. Inténtalo otra vez."
      });
    }

    return res.json({ text: answer });

  } catch (error) {
    console.error(
      "Error al generar comentarios:",
      error?.message || "unknown"
    );

    return res.status(500).json({
      error: "No se pudieron generar los comentarios. Comprueba la conexión e inténtalo de nuevo."
    });
  }
});

app.listen(port, () => {
  console.log(`Comentarios disponible en el puerto ${port}`);
});
