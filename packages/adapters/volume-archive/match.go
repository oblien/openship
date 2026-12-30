package main

import (
	"fmt"
	"regexp"
	"strings"
)

// BusyBox tests exclusions at component boundaries. Check the leaf first,
// then its parents only for multi-component globs. Pruning a matching
// directory in the walker also excludes everything below it.
type pattern []*regexp.Regexp

func (p pattern) matches(name string) bool {
	for i := len(p) - 1; i >= 0; i-- {
		slash := strings.LastIndexByte(name, '/')
		if !p[i].MatchString(name[slash+1:]) {
			return false
		}
		if i == 0 {
			return true
		}
		if slash < 0 {
			return false
		}
		name = name[:slash]
	}
	return false
}

// Split shell globs into escaped literals, wildcard characters and POSIX
// bracket expressions. Go's path.Match lacks [!...] and [:class:] support.
var globToken = regexp.MustCompile(`(?s)\\.|\[[!^]?\]?(?:\[:[a-z]+:\]|\\.|[^\]])+\]|.`)

func globPart(token string) string {
	switch token {
	case "*":
		return ".*"
	case "?":
		return "."
	}
	if len(token) > 1 && token[0] == '[' {
		if token[1] == '!' {
			token = "[^" + token[2:]
		}
		// Go's POSIX classes are ASCII. Match letters in UTF-8 names as well.
		return strings.ReplaceAll(token, "[:alpha:]", `\pL`)
	}
	if len(token) > 1 && token[0] == '\\' {
		token = token[1:]
	}
	return regexp.QuoteMeta(token)
}

func compilePattern(glob string) (pattern, error) {
	var p pattern
	for _, part := range strings.Split(glob, "/") {
		expr := globToken.ReplaceAllStringFunc(part, globPart)
		matcher, err := regexp.Compile("(?s)^" + expr + "$")
		if err != nil {
			return nil, fmt.Errorf("invalid backup exclusion %q: %w", glob, err)
		}
		p = append(p, matcher)
	}
	return p, nil
}
