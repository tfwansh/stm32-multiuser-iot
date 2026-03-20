#include "script_engine.h"
#include <stdio.h>
#include <string.h>
#include <stdlib.h>

static Instruction g_script[MAX_INSTRUCTIONS];
static int g_script_len = 0;
static bool g_script_valid = false;

void script_engine_init(void) {
    g_script_len = 0;
    g_script_valid = false;
}

// Simple text-based parser
// Format:
// LV <dest> <var_id>
// LC <dest> <float_val>
// SV <var_id> <src_reg>
// ADD <dest> <src1> <src2>
// SUB <dest> <src1> <src2>
// MUL <dest> <src1> <src2>
// DIV <dest> <src1> <src2>
// C_GT <dest> <src1> <src2>
// C_LT <dest> <src1> <src2>
// JMPF <cond_reg> <offset>
// JMP <offset>
// END
bool script_parse(const char* payload) {
    // Copy payload because strtok modifies the string
    char buffer[1024];
    strncpy(buffer, payload, sizeof(buffer)-1);
    buffer[sizeof(buffer)-1] = '\0';
    
    int pc = 0;
    char* line = strtok(buffer, "\n");
    
    while(line != NULL && pc < MAX_INSTRUCTIONS) {
        // Skip empty lines & carriages
        if(strlen(line) < 2) {
            line = strtok(NULL, "\n");
            continue;
        }
        
        char op_str[16];
        int d = 0, a1 = 0, a2 = 0;
        float f = 0.0f;
        int parsed = sscanf(line, "%15s", op_str);
        if(parsed == 1) {
            Instruction instr = { OP_END, 0, 0, {0} };
            
            if(strcmp(op_str, "LV") == 0) {
                sscanf(line, "%*s %d %d", &d, &a1);
                instr.op = OP_LOAD_VAR;
                instr.dest = d;
                instr.arg1 = a1;
            } else if(strcmp(op_str, "LC") == 0) {
                sscanf(line, "%*s %d %f", &d, &f);
                instr.op = OP_LOAD_CONST;
                instr.dest = d;
                instr.farg = f;
            } else if(strcmp(op_str, "SV") == 0) {
                sscanf(line, "%*s %d %d", &d, &a1);
                instr.op = OP_STORE_VAR;
                instr.dest = d; // var_id
                instr.arg1 = a1; // reg_id
            } else if(strcmp(op_str, "ADD") == 0) {
                sscanf(line, "%*s %d %d %d", &d, &a1, &a2);
                instr.op = OP_ADD; instr.dest = d; instr.arg1 = a1; instr.arg2 = a2;
            } else if(strcmp(op_str, "SUB") == 0) {
                sscanf(line, "%*s %d %d %d", &d, &a1, &a2);
                instr.op = OP_SUB; instr.dest = d; instr.arg1 = a1; instr.arg2 = a2;
            } else if(strcmp(op_str, "MUL") == 0) {
                sscanf(line, "%*s %d %d %d", &d, &a1, &a2);
                instr.op = OP_MUL; instr.dest = d; instr.arg1 = a1; instr.arg2 = a2;
            } else if(strcmp(op_str, "DIV") == 0) {
                sscanf(line, "%*s %d %d %d", &d, &a1, &a2);
                instr.op = OP_DIV; instr.dest = d; instr.arg1 = a1; instr.arg2 = a2;
            } else if(strcmp(op_str, "C_GT") == 0) {
                sscanf(line, "%*s %d %d %d", &d, &a1, &a2);
                instr.op = OP_CMP_GT; instr.dest = d; instr.arg1 = a1; instr.arg2 = a2;
            } else if(strcmp(op_str, "C_LT") == 0) {
                sscanf(line, "%*s %d %d %d", &d, &a1, &a2);
                instr.op = OP_CMP_LT; instr.dest = d; instr.arg1 = a1; instr.arg2 = a2;
            } else if(strcmp(op_str, "JMPF") == 0) {
                sscanf(line, "%*s %d %d", &d, &a1);
                instr.op = OP_JMP_FALSE; instr.dest = d; instr.arg1 = a1; // dest = cond, arg1 = offset
            } else if(strcmp(op_str, "JMP") == 0) {
                sscanf(line, "%*s %d", &d);
                instr.op = OP_JMP; instr.dest = d; // offset
            } else if(strcmp(op_str, "END") == 0) {
                instr.op = OP_END;
            }
            g_script[pc++] = instr;
        }
        
        line = strtok(NULL, "\n");
    }
    
    // Always insert an END just in case
    if(pc < MAX_INSTRUCTIONS) {
        g_script[pc].op = OP_END;
    } else {
        g_script[MAX_INSTRUCTIONS-1].op = OP_END;
    }
    
    g_script_len = pc;
    g_script_valid = true;
    return true;
}

void script_execute(const ScriptInputs* inputs, ScriptOutputs* outputs) {
    if (!g_script_valid || g_script_len == 0) return;
    
    float regs[MAX_REGISTERS] = {0.0f};
    int pc = 0;
    
    // Copy previous outputs to detect differences
    uint32_t prev_dac1 = outputs->dac1;
    uint32_t prev_dac2 = outputs->dac2;
    bool prev_led6 = outputs->led6;

    while(pc < MAX_INSTRUCTIONS) {
        Instruction instr = g_script[pc];
        switch(instr.op) {
            case OP_END:
                goto end_eval;
                
            case OP_LOAD_VAR: {
                if (instr.dest >= MAX_REGISTERS) break;
                float val = 0.0f;
                switch(instr.arg1) {
                    case VAR_TEMP: val = inputs->temp; break;
                    case VAR_HUMID: val = inputs->humid; break;
                    case VAR_PRESS: val = inputs->press; break;
                    case VAR_ADC0: val = inputs->adc[0]; break;
                    case VAR_ADC1: val = inputs->adc[1]; break;
                    case VAR_ADC2: val = inputs->adc[2]; break;
                    case VAR_ADC3: val = inputs->adc[3]; break;
                    case VAR_ADC4: val = inputs->adc[4]; break;
                    case VAR_ADC5: val = inputs->adc[5]; break;
                    case VAR_DAC1: val = (float)outputs->dac1; break;
                    case VAR_DAC2: val = (float)outputs->dac2; break;
                    case VAR_LED6: val = outputs->led6 ? 1.0f : 0.0f; break;
                    default: break;
                }
                regs[instr.dest] = val;
                break;
            }
            case OP_LOAD_CONST:
                if (instr.dest < MAX_REGISTERS) regs[instr.dest] = instr.farg;
                break;
                
            case OP_STORE_VAR: {
                if (instr.arg1 >= MAX_REGISTERS) break;
                float val = regs[instr.arg1];
                switch(instr.dest) { // dest is var_id here
                    case VAR_DAC1: outputs->dac1 = (uint32_t)val; break;
                    case VAR_DAC2: outputs->dac2 = (uint32_t)val; break;
                    case VAR_LED6: outputs->led6 = (val > 0.5f); break;
                    default: break; // read-only variables cannot be written
                }
                break;
            }
            case OP_ADD:
                if (instr.dest < MAX_REGISTERS && instr.arg1 < MAX_REGISTERS && instr.arg2 < MAX_REGISTERS)
                    regs[instr.dest] = regs[instr.arg1] + regs[instr.arg2];
                break;
            case OP_SUB:
                if (instr.dest < MAX_REGISTERS && instr.arg1 < MAX_REGISTERS && instr.arg2 < MAX_REGISTERS)
                    regs[instr.dest] = regs[instr.arg1] - regs[instr.arg2];
                break;
            case OP_MUL:
                if (instr.dest < MAX_REGISTERS && instr.arg1 < MAX_REGISTERS && instr.arg2 < MAX_REGISTERS)
                    regs[instr.dest] = regs[instr.arg1] * regs[instr.arg2];
                break;
            case OP_DIV:
                if (instr.dest < MAX_REGISTERS && instr.arg1 < MAX_REGISTERS && instr.arg2 < MAX_REGISTERS)
                    if (regs[instr.arg2] != 0.0f) regs[instr.dest] = regs[instr.arg1] / regs[instr.arg2];
                break;
            case OP_CMP_GT:
                if (instr.dest < MAX_REGISTERS && instr.arg1 < MAX_REGISTERS && instr.arg2 < MAX_REGISTERS)
                    regs[instr.dest] = (regs[instr.arg1] > regs[instr.arg2]) ? 1.0f : 0.0f;
                break;
            case OP_CMP_LT:
                if (instr.dest < MAX_REGISTERS && instr.arg1 < MAX_REGISTERS && instr.arg2 < MAX_REGISTERS)
                    regs[instr.dest] = (regs[instr.arg1] < regs[instr.arg2]) ? 1.0f : 0.0f;
                break;
            case OP_JMP_FALSE:
                if (instr.dest < MAX_REGISTERS && regs[instr.dest] <= 0.5f) {
                    pc += instr.arg1 - 1; // -1 because loop adds 1
                }
                break;
            case OP_JMP:
                pc += instr.dest - 1; // offset is in dest
                break;
            default:
                break;
        }
        pc++;
    }
    
end_eval:
    // Bound outputs
    if(outputs->dac1 > 4095) outputs->dac1 = 4095;
    if(outputs->dac2 > 4095) outputs->dac2 = 4095;
    
    // Determine if execution modified any outputs
    if(outputs->dac1 != prev_dac1 || outputs->dac2 != prev_dac2 || outputs->led6 != prev_led6) {
        outputs->outputs_changed = true;
    } else {
        outputs->outputs_changed = false;
    }
}
