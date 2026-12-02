"""
LangGraph (Python): a ReAct travel assistant with a weather tool and a researcher
sub-agent (its own compiled graph, called as a tool). Two turns on one thread.
No tracing code: agent-trace attaches through its .pth hook and env vars only.
"""

import os
import time

from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import MemorySaver
from langgraph.prebuilt import create_react_agent

BASE_URL = os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:4400/v1")


def model() -> ChatOpenAI:
    return ChatOpenAI(model="mock-gpt", api_key=os.environ.get("OPENAI_API_KEY", "demo"), base_url=BASE_URL)


@tool
def get_weather(city: str) -> str:
    """Current weather for a city."""
    return f"sunny, 21°C in {city}"


@tool
def search_guides(query: str) -> str:
    """Search travel guides."""
    return f'top guide for "{query}": Galata Tower at sunset'


researcher = create_react_agent(model(), [search_guides], name="researcher")


@tool
def ask_researcher(topic: str) -> str:
    """Delegate a research question to the researcher agent."""
    out = researcher.invoke({"messages": [{"role": "user", "content": topic}]})
    return out["messages"][-1].content


assistant = create_react_agent(model(), [get_weather, ask_researcher], checkpointer=MemorySaver())

config = {"configurable": {"thread_id": os.environ.get("DEMO_THREAD", f"langgraph-demo-{int(time.time())}")}}
for question in ["Plan an afternoon in Istanbul: what is the weather and what should I see?", "Thanks! Anything else?"]:
    out = assistant.invoke({"messages": [{"role": "user", "content": question}]}, config)
    print(f"> {question}\n< {out['messages'][-1].content}\n")
