"""
OpenAI Agents SDK: a triage agent with a time tool that hands off to a weather
specialist (its own tool). Chat Completions model, two turns on one session.
No tracing code: agent-trace attaches through its .pth hook and env vars only.
"""

import asyncio
import os
import time

from agents import Agent, OpenAIChatCompletionsModel, RunConfig, Runner, SQLiteSession, function_tool
from openai import AsyncOpenAI

client = AsyncOpenAI(base_url=os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:4400/v1"), api_key=os.environ.get("OPENAI_API_KEY", "demo"))
model = OpenAIChatCompletionsModel(model="mock-gpt", openai_client=client)


@function_tool
def get_weather(city: str) -> str:
    """Current weather for a city."""
    return f"sunny, 21°C in {city}"


@function_tool
def local_time(city: str) -> str:
    """Local time in a city."""
    return f"14:05 in {city}"


weather_specialist = Agent(name="weather_specialist", instructions="You answer weather questions.", model=model, tools=[get_weather])
triage = Agent(
    name="triage",
    instructions="Check the local time, then hand weather questions to the weather specialist.",
    model=model,
    tools=[local_time],
    handoffs=[weather_specialist],
)


async def main() -> None:
    thread = os.environ.get("DEMO_THREAD", f"openai-agents-demo-{int(time.time())}")
    session = SQLiteSession(thread)
    for question in ["What is the weather in Istanbul right now?", "Thanks! Anything else?"]:
        result = await Runner.run(triage, question, session=session, run_config=RunConfig(group_id=thread, workflow_name="travel"))
        print(f"> {question}\n< {result.final_output}\n")


asyncio.run(main())
