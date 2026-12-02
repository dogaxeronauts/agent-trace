"""
Semantic Kernel: a ChatCompletionAgent with a weather plugin and a researcher agent exposed as a
plugin function (agent-as-tool). Streaming OpenAI-compatible chat completion, two turns on one
ChatHistoryAgentThread whose id is the conversation id. No tracing code: agent-trace attaches
through its .pth hook and env vars only.
"""

import asyncio
import os
from typing import Annotated

from openai import AsyncOpenAI
from semantic_kernel.agents import ChatCompletionAgent, ChatHistoryAgentThread
from semantic_kernel.connectors.ai.open_ai import OpenAIChatCompletion
from semantic_kernel.functions import kernel_function

client = AsyncOpenAI(base_url=os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:4400/v1"), api_key=os.environ.get("OPENAI_API_KEY", "demo"))
service = OpenAIChatCompletion(ai_model_id="mock-gpt", async_client=client)


class GuidesPlugin:
    @kernel_function(description="Search travel guides.")
    def search_guides(self, query: Annotated[str, "What to search for"]) -> str:
        return f'top guide for "{query}": Galata Tower at sunset'


researcher = ChatCompletionAgent(
    service=service,
    name="researcher",
    instructions="You research travel guides for cities.",
    plugins=[GuidesPlugin()],
)


class TravelPlugin:
    @kernel_function(description="Current weather for a city.")
    def get_weather(self, city: Annotated[str, "City name"]) -> str:
        return f"sunny, 21°C in {city}"

    @kernel_function(description="Ask the researcher sub-agent about sights in a city.")
    async def ask_researcher(self, question: Annotated[str, "The research question"]) -> str:
        response = await researcher.get_response(messages=question)
        return str(response.message.content)


assistant = ChatCompletionAgent(
    service=service,
    name="assistant",
    instructions="You are a helpful travel assistant. Use your tools.",
    plugins=[TravelPlugin()],
)


async def main() -> None:
    thread = ChatHistoryAgentThread(thread_id=os.environ.get("DEMO_THREAD", "semantic-kernel-demo"))
    for question in ("What's the weather in Istanbul and what should I see there?", "And in Izmir?"):
        print(f"> {question}")
        answer: list[str] = []
        async for chunk in assistant.invoke_stream(messages=question, thread=thread):
            answer.append(str(chunk.message.content or ""))
            thread = chunk.thread
        print(f"< {''.join(answer)}\n")


if __name__ == "__main__":
    asyncio.run(main())
