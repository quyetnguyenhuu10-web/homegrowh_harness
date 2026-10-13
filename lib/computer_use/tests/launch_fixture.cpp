// Harmless self-owned process for standalone CreateProcessW coverage.
int main(int argc, char** argv)
{
    return argc == 2 && argv[1][0] == 'o' && argv[1][1] == 'k'
        && argv[1][2] == '\0' ? 0 : 1;
}
