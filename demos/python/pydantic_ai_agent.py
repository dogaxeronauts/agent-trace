"""
Pydantic AI: an assistant with a weather tool and a researcher sub-agent called as a tool
(agent delegation). OpenAI Chat Completions model, two turns on one conversation.
No tracing code: agent-trace attaches through its .pth hook and env vars only.
"""

import asyncio
import os

from pydantic_ai import Agent, RunContext
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider

provider = OpenAIProvider(base_url=os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:4400/v1"), api_key=os.environ.get("OPENAI_API_KEY", "demo"))
model = OpenAIChatModel("mock-gpt", provider=provider)

researcher = Agent(model, name="researcher", instructions="You research travel guides for cities.")


@researcher.tool_plain
def search_guides(query: str) -> str:
    """Search travel guides."""
    return f'top guide for "{query}": Galata Tower at sunset'


assistant = Agent(model, name="assistant", instructions="You are a helpful travel assistant. Use your tools.")


@assistant.tool_plain
def get_weather(city: str) -> str:
    """Current weather for a city."""
    return f"sunny, 21°C in {city}"


@assistant.tool
async def ask_researcher(ctx: RunContext[None], question: str) -> str:
    """Ask the researcher sub-agent about sights in a city."""
    result = await researcher.run(question, usage=ctx.usage)
    return result.output


async def main() -> None:
    thread = os.environ.get("DEMO_THREAD", "pydantic-ai-demo")
    history = None
    for question in ("What's the weather in Istanbul and what should I see there?", "And in Izmir?"):
        print(f"> {question}")
        result = await assistant.run(question, message_history=history, conversation_id=thread)
        history = result.all_messages()
        print(f"< {result.output}\n")


if __name__ == "__main__":
    asyncio.run(main())
