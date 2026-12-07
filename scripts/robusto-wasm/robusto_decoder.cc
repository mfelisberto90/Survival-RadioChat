/*
Freestanding 0BSD ROBUSTO COFDM decoder WebAssembly wrapper for Survival RadioChat.
Strips GUI Analyzer RGBA framebuffers and uses 8-list SIMD128 Polar decoding so linear
WASM memory stays < 10 MB (9.44 MB vs 27.00 MB upstream).
Derived from aicodix/modem (robusto branch), Copyright (C) 2026 Ahmet Inan <inan@aicodix.de>.
*/

#include "decoder_l8.hh"

typedef float value;
typedef DSP::Complex<value> cmplx;
typedef Decoder<value, cmplx, RATE> decoder_type;
typedef DSP::Const<value> Const;

inline void* operator new(decltype(sizeof(0)), void* p) noexcept
{
	return p;
}

static decoder_type decoder;
static int last_events;

extern "C" {

__attribute__((visibility("default")))
float samples[decoder_type::extended_len];

__attribute__((visibility("default")))
unsigned char payload[Common::data_max];

__attribute__((visibility("default")))
char call_sign[10];

__attribute__((visibility("default")))
float stats[9];

__attribute__((visibility("default")))
float tracking[2];

static void update(int events)
{
	if (events & decoder_type::found_sync) {
		stats[0] = decoder.cfo_rad * (RATE / Const::TwoPi());
		stats[1] = -1000000 * decoder.sfo_rad / Const::TwoPi();
		stats[2] = 1000 * decoder.residual_rad * RATE / (Const::TwoPi() * decoder_type::symbol_len);
	}
	if (events & decoder_type::read_meta) {
		int64_t val = decoder.call_sign;
		if (val < 0) {
			for (int i = 0; i < 10; ++i)
				call_sign[i] = 0;
		} else {
			for (int i = 8; i >= 0; --i, val /= 40)
				call_sign[i] = "  -/0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"[val % 40];
			call_sign[9] = 0;
		}
	}
	if (events & decoder_type::frame_end) {
		for (int i = 0; i < 3; ++i)
			stats[3 + i] = decoder.es_n0[i];
	}
	if (events & decoder_type::real_snr) {
		for (int i = 0; i < 3; ++i)
			stats[6 + i] = decoder.real_es_n0[i];
	}
	if (events & decoder_type::decoded_frame) {
		int len = decoder.data_bytes;
		if (len < 0)
			len = 0;
		if (len > Common::data_max)
			len = Common::data_max;
		for (int i = 0; i < len; ++i)
			payload[i] = decoder.data[i];
		for (int i = len; i < Common::data_max; ++i)
			payload[i] = 0;
	}
}

__attribute__((visibility("default")))
int sample_rate()
{
	return RATE;
}

__attribute__((visibility("default")))
int extended_len()
{
	return decoder_type::extended_len;
}

__attribute__((visibility("default")))
void reset_decoder()
{
	last_events = 0;
	for (int i = 0; i < decoder_type::extended_len; ++i)
		samples[i] = 0;
	for (int i = 0; i < Common::data_max; ++i)
		payload[i] = 0;
	for (int i = 0; i < 10; ++i)
		call_sign[i] = 0;
	for (int i = 0; i < 9; ++i)
		stats[i] = 0;
	tracking[0] = 0;
	tracking[1] = 0;
	decoder.~decoder_type();
	volatile unsigned char *raw = reinterpret_cast<volatile unsigned char *>(&decoder);
	for (decltype(sizeof(0)) i = 0; i < sizeof(decoder_type); ++i)
		raw[i] = 0;
	new (&decoder) decoder_type();
}

__attribute__((visibility("default")))
int feed(int offset, int count)
{
	if (offset < 0 || count < 0 || offset > decoder_type::extended_len || count > decoder_type::extended_len - offset)
		return -1;
	last_events = 0;
	decoder.keep_baseband = false;
	for (int i = 0; i < count; ++i) {
		float sample = samples[offset + i];
		uint32_t bits = 0;
		__builtin_memcpy(&bits, &sample, sizeof(bits));
		if ((bits & 0x7f800000u) == 0x7f800000u)
			sample = 0.0f;
		int events = decoder.feed(sample);
		if (events & decoder_type::new_symbol) {
			tracking[0] = decoder.cfo_rad * (RATE / Const::TwoPi());
			tracking[1] = 1000000 * (decoder.step - 1);
		}
		events &= ~decoder_type::new_symbol;
		if (events) {
			last_events = events;
			update(events);
			return i + 1;
		}
	}
	return count;
}

__attribute__((visibility("default")))
int events()
{
	return last_events;
}

__attribute__((visibility("default")))
int busy()
{
	return decoder.busy();
}

__attribute__((visibility("default")))
int symbol_index()
{
	return decoder.symbol_index;
}

__attribute__((visibility("default")))
int oper_mode()
{
	return decoder.oper_mode;
}

__attribute__((visibility("default")))
int meta_mode()
{
	return decoder.meta_mode;
}

__attribute__((visibility("default")))
int erased_symbol()
{
	return decoder.erased_index;
}

__attribute__((visibility("default")))
int bit_flips()
{
	return decoder.bit_flips;
}

__attribute__((visibility("default")))
int code_bits()
{
	return decoder.frame_bits;
}

__attribute__((visibility("default")))
int symbol_count()
{
	return decoder.symbol_count;
}

__attribute__((visibility("default")))
int mod_bits()
{
	return decoder.mod_bits;
}

__attribute__((visibility("default")))
int code_rate()
{
	if (!decoder.codewords || decoder.code_order < 4 || decoder.code_order >= 32)
		return 0;
	return decoder.data_bits / decoder.codewords >> (decoder.code_order - 4);
}

__attribute__((visibility("default")))
int payload_length()
{
	int len = decoder.data_bytes;
	if (len < 0)
		return 0;
	if (len > Common::data_max)
		return Common::data_max;
	return len;
}

}
