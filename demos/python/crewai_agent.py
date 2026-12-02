"""
CrewAI: a two-agent crew (researcher → writer), each with its own tool and task.
Two kickoffs on one session (the session id travels in the kickoff inputs).
No tracing code: agent-trace attaches through its .pth hook and env vars only.
"""

import os
import time

os.environ.setdefault("CREWAI_DISABLE_TELEMETRY", "true")
os.environ.setdefault("CREWAI_TRACING_ENABLED", "false")
os.environ.setdefault("OTEL_SDK_DISABLED", "true")

from crewai import LLM, Agent, Crew, Process, Task  # noqa: E402
from crewai.tools import tool  # noqa: E402

llm = LLM(model="openai/mock-gpt", base_url=os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:4400/v1"), api_key=os.environ.get("OPENAI_API_KEY", "demo"))


@tool("search_guides")
def search_guides(query: str) -> str:
    """Search travel guides for a topic."""
    return f'top guide for "{query}": Galata Tower at sunset'


@tool("get_weather")
def get_weather(city: str) -> str:
    """Current weather for a city."""
    return f"sunny, 21°C in {city}"


researcher = Agent(role="Researcher", goal="Find what to see in {city}", backstory="A meticulous travel researcher.", tools=[search_guides], llm=llm, verbose=False)
writer = Agent(role="Writer", goal="Write a short afternoon plan for {city}", backstory="A concise travel writer.", tools=[get_weather], llm=llm, verbose=False)

research = Task(description="Research the top sight in {city}.", expected_output="One sight.", agent=researcher)
plan = Task(description="Check the weather and write an afternoon plan for {city}.", expected_output="A two-line plan.", agent=writer, context=[research])

crew = Crew(agents=[researcher, writer], tasks=[research, plan], process=Process.sequential, verbose=False)

thread = os.environ.get("DEMO_THREAD", f"crewai-demo-{int(time.time())}")
for city in ["Istanbul", "Izmir"]:
    result = crew.kickoff(inputs={"city": city, "session_id": thread})
    print(f"> plan for {city}\n< {result.raw}\n")
