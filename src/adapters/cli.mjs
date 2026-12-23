import { spawn } from 'node:child_process';

export function createCliAdapter(options = {}) {
  const command = options.command;
  const args = Array.isArray(options.args) ? options.args : [];
  const timeoutMs = Number(options.timeoutMs || 30000);
  const cwd = options.cwd || process.cwd();

  return {
    async handleMessage(ctx) {
      if (!command) {
        await ctx.reply('CLI adapter belum dikonfigurasi command-nya.');
        return;
      }
      if (ctx.text === '/help') {
        await ctx.reply(`CLI route (${ctx.route.id}) menjalankan: ${command} ${args.join(' ')}`);
        return;
      }

      const output = await new Promise((resolve, reject) => {
        const child = spawn(command, args, {
          cwd,
          env: {
            ...process.env,
            TG_ROUTE_ID: ctx.route.id,
            TG_CHAT_ID: String(ctx.chatId),
            TG_THREAD_ID: ctx.threadId ? String(ctx.threadId) : '',
            TG_TEXT: ctx.text,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          reject(new Error(`CLI timeout after ${timeoutMs}ms`));
        }, timeoutMs);

        child.stdout.on('data', (d) => (stdout += d.toString()));
        child.stderr.on('data', (d) => (stderr += d.toString()));
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0) resolve(stdout.trim() || '(ok, no output)');
          else reject(new Error(stderr.trim() || `Exit code ${code}`));
        });

        child.stdin.write(ctx.text);
        child.stdin.end();
      });

      await ctx.reply(output);
    },
  };
}
