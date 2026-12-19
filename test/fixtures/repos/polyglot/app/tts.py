from openai import OpenAI

client = OpenAI()

# Realtime session settings for the narrator
REALTIME_MODEL = "gpt-realtime-2.1-mini"


def narrate(text: str, voice: str = "onyx") -> bytes:
    resp = client.audio.speech.create(model="tts-1", voice=voice, input=text)
    return resp.read()
