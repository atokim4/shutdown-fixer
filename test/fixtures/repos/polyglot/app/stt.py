from openai import OpenAI

client = OpenAI()


def transcribe(path: str, lang: str | None = None):
    with open(path, "rb") as f:
        return client.audio.transcriptions.create(
            model="whisper-1",
            file=f,
            language=lang,
            response_format="verbose_json",
            timestamp_granularities=["word"],
        )
