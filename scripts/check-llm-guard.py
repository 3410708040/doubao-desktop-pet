"""故障注入自检 2：熔断必须是「同一个实例连续失败」才计得准。

上一版每次 run() 都新建 AsyncLLM，熔断计数器跟着实例一起归零，
所以永远停在「失败 1/3」。实际运行时（见 service_context._init_service_context）
所有 client 共用同一个 agent_engine / LLM 实例，熔断是共享的 —— 这一版就照这个来测。
"""

import asyncio
import sys
import time

ROOT = r"E:\project\doubao-desktop-pet\Open-LLM-VTuber"
sys.path.insert(0, ROOT)

from src.open_llm_vtuber.agent.stateless_llm.openai_compatible_llm import AsyncLLM  # noqa: E402


async def main():
    llm = AsyncLLM(
        model="no-such-model:1b",
        base_url="http://127.0.0.1:11434/v1",
        timeout=6,
        first_packet_timeout=6,
        idle_timeout=6,
        max_retries=0,  # 关掉重试，单看熔断：第 3 次失败后第 4 次应该 0 秒返回
        breaker_threshold=3,
        breaker_cooldown=15,
    )
    for i in range(1, 6):
        t0 = time.monotonic()
        out = []
        async for piece in llm.chat_completion(
            [{"role": "user", "content": "你好"}],
            system="回答短一点",
        ):
            if isinstance(piece, str):
                out.append(piece)
        cost = time.monotonic() - t0
        print(
            f"[第{i}次] {cost:.2f}s  fails={llm.breaker.fails}  "
            f"open_until={llm.breaker.open_until:.0f}  => {''.join(out)[:60]}",
            flush=True,
        )


if __name__ == "__main__":
    asyncio.run(main())
