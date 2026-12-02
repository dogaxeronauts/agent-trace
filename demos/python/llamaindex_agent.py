"""
LlamaIndex: a FunctionAgent with a weather tool and a researcher sub-agent
(another FunctionAgent) exposed as a tool. The session id is the agent memory's
``session_id``. No tracing code: agent-trace attaches through its .pth hook and
env vars only.
"""

import asyncio
import os
import time

from llama_index.core.agent.workflow import FunctionAgent
from llama_index.core.memory import Memory
from llama_index.llms.openai_like import OpenAILike

llm = OpenAILike(
    model="mock-gpt",
    api_base=os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:4400/v1"),
    api_key=os.environ.get("OPENAI_API_KEY", "demo"),
    is_chat_model=True,
    is_function_calling_model=True,
    context_window=8192,
    # Ask the provider to report token usage on streamed responses.
    additional_kwargs={"stream_options": {"include_usage": True}},
)


def get_weather(city: str) -> str:
    """Current weather for a city."""
    return f"sunny, 21°C in {city}"


def search_guides(query: str) -> str:
    """Search travel guides for a topic."""
    return f'top guide for "{query}": Galata Tower at sunset'


researcher = FunctionAgent(name="researcher", description="Finds sights in travel guides.", tools=[search_guides], llm=llm, system_prompt="You research sights.")


async def ask_researcher(question: str) -> str:
    """Ask the researcher sub-agent a travel question."""
    return str(await researcher.run(question))


assistant = FunctionAgent(name="assistant", tools=[get_weather, ask_researcher], llm=llm, system_prompt="You are a concise travel assistant.")


async def main() -> None:
    thread = os.environ.get("DEMO_THREAD", f"llamaindex-demo-{int(time.time())}")
    memory = Memory.from_defaults(session_id=thread, token_limit=40000)
    for q in ["What's the weather in Istanbul and what should I see there?", "And in Izmir?"]:
        answer = await assistant.run(q, memory=memory)
        print(f"> {q}\n< {answer}\n")


asyncio.run(main())
