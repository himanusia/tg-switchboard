export function createWebhookAdapter(options = {}) {
  const url = options.url;
  const timeoutMs = Number(options.timeoutMs || 30000);
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };

  return {
    async handleMessage(ctx) {
      if (!url) {
        await ctx.reply('Webhook adapter tidak memiliki URL terkonfigurasi.');
        return;
      }
      if (ctx.text === '/help') {
        await ctx.reply(`Webhook route (${ctx.route.id}) meneruskan pesan ke ${url}.`);
        return;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            routeId: ctx.route.id,
            chatId: ctx.chatId,
            threadId: ctx.threadId,
            text: ctx.text,
            from: ctx.msg.from || null,
          }),
        });
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = await res.json();
          if (data?.reply) {
            await ctx.reply(String(data.reply), { parseMode: data.parseMode || null });
          } else if (data?.text) {
            await ctx.reply(String(data.text), { parseMode: data.parseMode || null });
          }
        } else {
          const txt = (await res.text()).trim();
          if (txt) await ctx.reply(txt);
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
