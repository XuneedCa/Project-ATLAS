/**
 * ATLAS Edge Relay Worker (Cloudflare Worker)
 * Project: ATLAS — ATLAS Tools Learning And Science
 * 职责：接收大陆云服务器加密请求，校验 X-Internal-Auth 签名，向 Google Gemini 发起 SSE 流式转发
 */

const GEMINI_API_HOST = "https://generativelanguage.googleapis.com";

export default {
  async fetch(request, env) {
    // 1. 处理预检请求
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Internal-Auth",
        },
      });
    }

    if (request.method !== "POST" && request.method !== "GET") {
      return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
        status: 405,
        headers: { "Content-Type": "application/json" },
      });
    }

    // 2. 校验源站内部签名头 X-Internal-Auth，拒绝任何公网直接调用
    const clientSignature = request.headers.get("X-Internal-Auth");
    if (!env.INTERNAL_RELAY_TOKEN || clientSignature !== env.INTERNAL_RELAY_TOKEN) {
      return new Response(
        JSON.stringify({ error: "Forbidden: Invalid ATLAS Internal Relay Signature" }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      );
    }

    // 2.5 GET /models：实时拉取 Gemini 模型列表
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.endsWith("/models")) {
      const upstreamRes = await fetch(
        `${GEMINI_API_HOST}/v1beta/models?key=${encodeURIComponent(env.GEMINI_API_KEY)}&pageSize=100`
      );
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
        status: 405,
        headers: { "Content-Type": "application/json" },
      });
    }

    try {
      const payload = await request.json();
      const model = payload.model || "gemini-2.5-flash";
      const streamMode = payload.stream !== false;
      const endpoint = streamMode ? "streamGenerateContent?alt=sse" : "generateContent";
      const separator = streamMode ? "&" : "?";

      const targetUrl = `${GEMINI_API_HOST}/v1beta/models/${encodeURIComponent(
        model
      )}:${endpoint}${separator}key=${env.GEMINI_API_KEY}`;

      // 3. 强制注入 Google 原生第 3 层 Safety Settings 最高安全锁
      const enforcedSafetySettings = [
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_LOW_AND_ABOVE" },
        { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_LOW_AND_ABOVE" },
        { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_LOW_AND_ABOVE" },
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_LOW_AND_ABOVE" },
      ];

      const upstreamBody = {
        contents: payload.contents,
        systemInstruction: payload.systemInstruction,
        generationConfig: payload.generationConfig || {
          temperature: 0.4,
          maxOutputTokens: 2048,
        },
        safetySettings: enforcedSafetySettings,
      };

      const upstreamResponse = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(upstreamBody),
      });

      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        headers: {
          "Content-Type": streamMode ? "text/event-stream; charset=utf-8" : "application/json",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive",
        },
      });
    } catch (err) {
      return new Response(
        JSON.stringify({ error: "ATLAS Edge Relay Error", detail: String(err) }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      );
    }
  },
};
