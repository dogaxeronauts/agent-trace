"""
AutoGen AgentChat: an assistant with a weather tool and a researcher agent wrapped as a tool
(AgentTool). Streaming OpenAI-compatible model client, two turns; the conversation id travels in
the task message metadata. No tracing code: agent-trace attaches through its .pth hook and env vars.
"""

import asyncio
import os

from autogen_agentchat.agents import AssistantAgent
from autogen_agentchat.messages import TextMessage
from autogen_agentchat.tools import AgentTool
from autogen_core.models import ModelFamily, ModelInfo
from autogen_ext.models.openai import OpenAIChatCompletionClient

client = OpenAIChatCompletionClient(
    model="mock-gpt",
    base_url=os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:4400/v1"),
    api_key=os.environ.get("OPENAI_API_KEY", "demo"),
    model_info=ModelInfo(vision=False, function_calling=True, json_output=False, family=ModelFamily.UNKNOWN, structured_output=False),
    stream_options={"include_usage": True},
)


def get_weather(city: str) -> str:
    """Current weather for a city."""
    return f"sunny, 21°C in {city}"


def search_guides(query: str) -> str:
    """Search travel guides."""
    return f'top guide for "{query}": Galata Tower at sunset'


researcher = AssistantAgent(
    "researcher",
    model_client=client,
    tools=[search_guides],
    description="Researches sights in a city.",
    system_message="You research travel guides for cities.",
    reflect_on_tool_use=True,
    model_client_stream=True,
)

assistant = AssistantAgent(
    "assistant",
    model_client=client,
    tools=[get_weather, AgentTool(researcher)],
    system_message="You are a helpful travel assistant. Use your tools.",
    reflect_on_tool_use=True,
    model_client_stream=True,
    max_tool_iterations=4,
)


async def main() -> None:
    thread = os.environ.get("DEMO_THREAD", "autogen-demo")
    for question in ("What's the weather in Istanbul and what should I see there?", "And in Izmir?"):
        print(f"> {question}")
        result = await assistant.run(task=TextMessage(content=question, source="user", metadata={"thread_id": thread}))
        print(f"< {result.messages[-1].to_text()}\n")
    await client.close()


if __name__ == "__main__":
    asyncio.run(main())
